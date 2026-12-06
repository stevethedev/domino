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
import { USER_SEARCH_MAX } from "../JiraSource";
import {
  countLimit,
  countsAreEstimates,
  countValues,
  FIELD_VALUE,
  lookUpAssignees,
  MAX_COUNTED_VALUES,
  valueClause,
  type CountField,
} from "../valueCounts";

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
    expect(valueClause("assignee", "Ada", false, { Ada: [] })).toBe("none");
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
  async function check(source: JiraSource, siteId: string): Promise<number> {
    const site = getOrThrow(new Map(sites.map((s) => [s.id, s])), siteId);
    const query = site.baseJql ?? "";
    const nodes = (await source.fetchByJql(siteId, query)).issues.map((i) => issueNode(i, site));
    const accounts = assigneeAccountsOf(nodes, [...new Set(nodes.flatMap((n) => n.assigneeName ?? []))], sites);
    let exact = 0;
    for (const field of Object.keys(FIELD_VALUE) as CountField[]) {
      const values = [...new Set(nodes.map(FIELD_VALUE[field]))];
      const counts = await countValues(source, [{ siteId, query }], sites, field, values, accounts);
      for (const v of values) {
        const c = getOrThrow(new Map(Object.entries(counts)), v);
        if (!c.exact) continue;
        expect(c.n, `${field} ${v}`).toBe(nodes.filter((x) => FIELD_VALUE[field](x) === v).length);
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
  const searchedNode = (siteId: string, key: string, assigneeName?: string): GraphNode => ({
    uid: `${siteId}:${key}`,
    siteId,
    siteLabel: siteId,
    key,
    summary: key,
    issueType: "Story",
    statusName: "To Do",
    statusCategory: "todo",
    url: "",
    ghost: false,
    assigneeName,
  });

  it("sums the sites, and counts a bounded number of values", async () => {
    const source = new FixtureSource(mockSites, mockLinkTypes);
    const count = vi.spyOn(source, "countByJql");
    const searches = [
      { siteId: "acme", query: "project = CORE" },
      { siteId: "acme", query: "project = WEB" },
    ];
    const one = async (query: string): Promise<number> =>
      (await source.fetchByJql("acme", `(${query}) AND statusCategory = 3`)).issues.length;
    const both = await countValues(source, searches, sites, "category", ["done"]);
    expect(both).toEqual({ done: { n: (await one("project = CORE")) + (await one("project = WEB")), exact: true } });
    count.mockClear();
    const many = Array.from({ length: MAX_COUNTED_VALUES + 10 }, (_, i) => `S${i}`);
    expect(Object.keys(await countValues(source, [searches[0]], sites, "status", many))).toHaveLength(MAX_COUNTED_VALUES);
    expect(count).toHaveBeenCalledTimes(MAX_COUNTED_VALUES);
  });

  it("lets a site's tickets searched stand in where it can't count a value, or fails to, as a lower bound", async () => {
    const source = new FixtureSource(mockSites, mockLinkTypes, new Set(["partner"]));
    const searches = [
      { siteId: "acme", query: "project = CORE" },
      { siteId: "partner", query: "project = PAY" },
    ];
    const searched = [searchedNode("partner", "PAY-1", "Priya Raman"), searchedNode("partner", "PAY-2", "Priya Raman")];
    const onAcme = await source.countByJql("acme", '(project = CORE) AND assignee in ("acc-priya-raman")');
    expect(onAcme).toBeGreaterThan(0);
    const count = vi.spyOn(source, "countByJql");
    const askedPartner = (): boolean => count.mock.calls.some(([siteId]) => siteId === "partner");
    // Acme counts Priya by her account id; Partner's request fails, so its two tickets searched stand in.
    const accounts = { acme: { "Priya Raman": ["acc-priya-raman"] }, partner: { "Priya Raman": ["acc-priya-partner"] } };
    const counts = await countValues(source, searches, sites, "assignee", ["Priya Raman"], accounts, searched);
    expect(askedPartner()).toBe(true);
    expect(counts).toEqual({ "Priya Raman": { n: onAcme + 2, exact: false } });
    // Without her account id on Partner, it can't count her at all: no request, and the same stand-in.
    count.mockClear();
    const unmapped = await countValues(source, searches, sites, "assignee", ["Priya Raman"], { acme: accounts.acme }, searched);
    expect(askedPartner()).toBe(false);
    expect(unmapped).toEqual({ "Priya Raman": { n: onAcme + 2, exact: false } });
    // Jira can't count "unknown" on any site, and none were searched.
    expect(await countValues(source, [searches[0]], sites, "category", ["unknown"])).toEqual({ unknown: { n: 0, exact: false } });
  });

  it("keeps a search's counts, every filter's together, within one limit of requests at a time", async () => {
    const inner = new FixtureSource(mockSites, mockLinkTypes);
    let inFlight = 0;
    let most = 0;
    const source = Object.assign(Object.create(inner) as FixtureSource, {
      countByJql: async (s: string, j: string) => {
        most = Math.max(most, ++inFlight);
        await new Promise((r) => setTimeout(r, 1));
        inFlight--;
        return inner.countByJql(s, j);
      },
    });
    const searches = [{ siteId: "acme", query: "project = CORE" }];
    const limit = countLimit();
    await Promise.all([
      countValues(source, searches, sites, "status", ["To Do", "In Progress", "Done", "Blocked"], {}, [], limit),
      countValues(source, searches, sites, "type", ["Bug", "Story", "Task", "Epic"], {}, [], limit),
    ]);
    expect(most).toBe(limit.concurrency);
  });
});

describe("countsAreEstimates", () => {
  it("is true when a Jira site counts, as Jira's counts are approximate; GitHub's are exact", () => {
    expect(countsAreEstimates([{ siteId: "acme", query: "" }], sites)).toBe(true);
    expect(countsAreEstimates([{ siteId: "gh", query: "" }], sites)).toBe(false);
    expect(
      countsAreEstimates(
        [
          { siteId: "gh", query: "" },
          { siteId: "partner", query: "" },
        ],
        sites,
      ),
    ).toBe(true);
  });
});

describe("lookUpAssignees", () => {
  const fixtures = (): FixtureSource => new FixtureSource(mockSites, mockLinkTypes);

  it("finds each name's account ids on every Jira site, and none where nobody has it", async () => {
    const found = await lookUpAssignees(fixtures(), sites, ["acme", "partner", "gh"], ["Noor Haddad", "Priya Raman", UNASSIGNED]);
    expect(found).toEqual({
      accounts: {
        acme: { "Noor Haddad": [], "Priya Raman": ["acc-priya-raman"] },
        partner: { "Noor Haddad": ["acc-noor-haddad"], "Priya Raman": [] },
      },
      unsettled: {},
    });
  });

  it("keeps the ids seen, and leaves a name it can't settle as seen", async () => {
    const source = fixtures();
    const crowd = Array.from({ length: USER_SEARCH_MAX }, (_, i) => ({ accountId: `x${i}`, displayName: `Ann ${i}` }));
    vi.spyOn(source, "findUsers").mockImplementation((siteId, name) =>
      siteId === "partner"
        ? Promise.reject(new Error("503"))
        : Promise.resolve(name === "Ann" ? crowd : [{ accountId: "b2", displayName: "Bo" }]),
    );
    const seen = { acme: { Bo: ["b1"] }, partner: { Bo: ["p1"] } };
    expect(await lookUpAssignees(source, sites, ["acme", "partner"], ["Bo", "Ann"], seen)).toEqual({
      accounts: {
        acme: { Bo: ["b1", "b2"] }, // Ann: the answer was cut short without her
        partner: { Bo: ["p1"] }, // the lookup failed
      },
      unsettled: { acme: ["Ann"], partner: ["Bo", "Ann"] },
    });
  });

  it("can't settle a name from a full page, though it has the name: another account with it may be past the page", async () => {
    const source = fixtures();
    const page = [
      { accountId: "b1", displayName: "Bo" },
      ...Array.from({ length: USER_SEARCH_MAX - 1 }, (_, i) => ({ accountId: `x${i}`, displayName: `Bo ${i}` })),
    ];
    vi.spyOn(source, "findUsers").mockResolvedValue(page);
    expect(await lookUpAssignees(source, sites, ["acme"], ["Bo"])).toEqual({
      accounts: { acme: { Bo: ["b1"] } },
      unsettled: { acme: ["Bo"] },
    });
  });
});

describe("countValues on assignees", () => {
  it("counts each name exactly across Jira sites, looking them up on the sites whose tickets didn't show them", async () => {
    const source = new FixtureSource(mockSites, mockLinkTypes);
    const searches = [
      { siteId: "acme", query: "project in (CORE, WEB)" },
      { siteId: "partner", query: "project in (PAY, CORE)" },
    ];
    const seen = { partner: { "Noor Haddad": ["acc-noor-haddad"] } };
    const counts = await countValues(source, searches, sites, "assignee", ["Noor Haddad", "Priya Raman"], seen);
    const onPartner = await source.countByJql("partner", '(project in (PAY, CORE)) AND assignee in ("acc-noor-haddad")');
    const onAcme = await source.countByJql("acme", '(project in (CORE, WEB)) AND assignee in ("acc-priya-raman")');
    expect(onPartner * onAcme).toBeGreaterThan(0);
    expect(counts).toEqual({ "Noor Haddad": { n: onPartner, exact: true }, "Priya Raman": { n: onAcme, exact: true } });
  });

  it("says a count is at least, not exact, where a site's lookup couldn't settle the name", async () => {
    const source = new FixtureSource(mockSites, mockLinkTypes);
    const page = [
      { accountId: "acc-priya-raman", displayName: "Priya Raman" },
      ...Array.from({ length: USER_SEARCH_MAX - 1 }, (_, i) => ({ accountId: `x${i}`, displayName: `Priya ${i}` })),
    ];
    vi.spyOn(source, "findUsers").mockResolvedValue(page);
    const searches = [{ siteId: "acme", query: "project in (CORE, WEB)" }];
    const onAcme = await source.countByJql("acme", '(project in (CORE, WEB)) AND assignee in ("acc-priya-raman")');
    expect(await countValues(source, searches, sites, "assignee", ["Priya Raman"])).toEqual({ "Priya Raman": { n: onAcme, exact: false } });
  });
});
