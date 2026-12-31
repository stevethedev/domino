import { describe, expect, it, vi } from "vitest";
import { issueNode } from "../../graph/buildGraph";
import type { GraphNode } from "../../graph/types";
import type { SiteConfig, SiteKind } from "../../config/types";
import { NO_PRIORITY, UNASSIGNED } from "../../graph/visible";
import { getOrThrow } from "../../lib/guards";
import { FixtureSource } from "../FixtureSource";
import { FixtureGitHubApi } from "../github/FixtureGitHubApi";
import { GitHubSource } from "../github/GitHubSource";
import type { JiraSource } from "../JiraSource";
import { mockConfig, mockGitHub, mockLinkTypes, mockSites } from "../mockData";
import { assigneeAccountsOf } from "../narrowQuery";
import { lookUpAssignees, MAX_LOOKUPS } from "../assigneeLookup";
import { USER_SEARCH_MAX } from "../JiraSource";
import {
  countInGroups,
  countLimit,
  countsAreEstimates,
  countValues,
  FIELD_VALUE,
  MAX_COUNTED_VALUES,
  MAX_GROUP,
  MAX_GROUP_SEARCHES,
  searchDialectOf,
  valueClause,
  type CountField,
  type CountRunner,
} from "../valueCounts";

const sites = mockConfig.sites;

describe("valueClause", () => {
  it("writes Jira clauses by category id, name, empty field and account id", () => {
    expect(valueClause("category", "done", "jql")).toEqual({ add: "statusCategory = 3" });
    expect(valueClause("category", "unknown", "jql")).toBeNull();
    expect(valueClause("status", 'Say "hi"', "jql")).toEqual({ add: 'status = "Say \\"hi\\""' });
    expect(valueClause("priority", NO_PRIORITY, "jql")).toEqual({ add: "priority is EMPTY" });
    expect(valueClause("assignee", UNASSIGNED, "jql")).toEqual({ add: "assignee is EMPTY" });
    expect(valueClause("assignee", "Ada", "jql", { Ada: ["a1", "a2"] })).toEqual({ add: 'assignee in ("a1", "a2")' });
    expect(valueClause("assignee", "Ada", "jql")).toBeNull();
    expect(valueClause("assignee", "Ada", "jql", { Ada: [] })).toBe("none");
  });

  it("writes only what GitHub search can say exactly", () => {
    // An open issue's native status decides between to do and in progress, which search can't say on every server.
    expect(valueClause("category", "inprogress", "github")).toBeNull();
    expect(valueClause("category", "todo", "github")).toBeNull();
    expect(valueClause("category", "done", "github")).toEqual({ add: "is:closed" });
    // Issues can have native statuses named "Draft", and "Open" stands for issues with none.
    expect(valueClause("status", "Draft", "github")).toBeNull();
    expect(valueClause("status", "Open", "github")).toBeNull();
    expect(valueClause("category", "unknown", "github")).toBe("none");
    expect(valueClause("status", "Merged", "github")).toEqual({ add: "is:pr is:merged" });
    expect(valueClause("status", "Approved", "github")).toBeNull();
    // An issue can have a type of its own named "Pull request", which the filter shows with them and `is:pr` leaves out.
    expect(valueClause("type", "Pull request", "github")).toBeNull();
    expect(valueClause("type", "Issue", "github")).toBeNull();
    // Priorities come from issue fields, found by name: search can't say which ticket has one.
    expect(valueClause("priority", NO_PRIORITY, "github")).toBeNull();
    expect(valueClause("priority", "High", "github")).toBeNull();
    expect(valueClause("assignee", "Ada", "github")).toBeNull();
  });

  it("counts statuses by name on github.com, which has native issue statuses", () => {
    const clause = (value: string): unknown => valueClause("status", value, "githubStatuses");
    expect(clause("Backlog")).toEqual({ add: 'is:issue status:"Backlog"' });
    expect(clause("Ready for QA")).toEqual({ add: 'is:issue status:"Ready for QA"' });
    // Domino's own names: its tickets under the name, and issues whose native status has it.
    expect(clause("Draft")).toEqual({ add: '(is:pr is:open draft:true) OR (is:issue status:"Draft")' });
    expect(clause("Not planned")).toEqual({
      add: '(is:issue status:"Not planned") OR (is:issue is:closed no:status reason:"not planned")',
    });
    expect(clause("Duplicate")).toEqual({ add: '(is:issue status:"Duplicate") OR (is:issue is:closed no:status reason:duplicate)' });
    expect(clause("Merged")).toEqual({ add: "is:pr is:merged" });
    for (const name of ["Open", "Closed", "In review", "Approved", "Needs changes", "draft", "open"]) expect(clause(name)).toBeNull();
    // A name search can't quote.
    expect(clause('Say "hi"')).toBeNull();
    // Categories go by the status's category, and search only takes names.
    expect(valueClause("category", "todo", "githubStatuses")).toBeNull();
    expect(valueClause("category", "inprogress", "githubStatuses")).toBeNull();
    expect(valueClause("category", "done", "githubStatuses")).toEqual({ add: "is:closed" });
  });

  it("tells github.com from Enterprise Server", () => {
    const site = (baseUrl: string, kind: SiteKind = "github"): Pick<SiteConfig, "kind" | "baseUrl"> => ({ kind, baseUrl });
    expect(searchDialectOf(site("https://github.com"))).toBe("githubStatuses");
    expect(searchDialectOf(site("https://GitHub.com/"))).toBe("githubStatuses");
    expect(searchDialectOf(site("https://ghe.acme.example"))).toBe("github");
    expect(searchDialectOf(site("https://acme.atlassian.net", "jira"))).toBe("jql");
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

  it("sums the sites, and counts the values past the first ones in groups", async () => {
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
    const counts = await countValues(source, [searches[0]], sites, "status", many);
    expect(Object.values(counts).every((c) => c.n === 0 && c.exact)).toBe(true);
    expect(Object.keys(counts)).toHaveLength(MAX_COUNTED_VALUES + 10);
    expect(count).toHaveBeenCalledTimes(MAX_COUNTED_VALUES + 1); // the last ten count none together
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

  it("doesn't count names that differ only in case exactly, as the sites match them in any case and the filters exactly", async () => {
    const source = new FixtureSource(mockSites, mockLinkTypes);
    vi.spyOn(source, "countByJql").mockResolvedValue(5);
    const searches = [{ siteId: "acme", query: "project = CORE" }];
    for (const field of ["status", "type", "priority"] as const)
      expect(await countValues(source, searches, sites, field, ["In Review", "In review", "Done"])).toEqual({
        "In Review": { n: 0, exact: false },
        "In review": { n: 0, exact: false },
        Done: { n: 5, exact: true },
      });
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

describe("countValues across searches", () => {
  it("keeps every search's counts, one by one and grouped, within one limit of requests at a time", async () => {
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
    const searches = [
      { siteId: "acme", query: "project = CORE" },
      { siteId: "acme", query: "project = WEB" },
      { siteId: "partner", query: "project = PAY" },
    ];
    const statuses = Array.from({ length: MAX_COUNTED_VALUES + 120 }, (_, i) => `S${i}`);
    const limit = countLimit();
    await countValues(source, searches, sites, "status", statuses, {}, [], limit);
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

  it("looks up names with no ids yet first, MAX_LOOKUPS in all", async () => {
    const source = fixtures();
    const find = vi.spyOn(source, "findUsers");
    const names = Array.from({ length: MAX_LOOKUPS }, (_, i) => `N${i}`);
    await lookUpAssignees(source, sites, ["acme", "partner"], names, { acme: { N0: ["x"] } });
    expect(find).toHaveBeenCalledTimes(MAX_LOOKUPS);
    expect(find.mock.calls.some(([siteId, name]) => siteId === "acme" && name === "N0")).toBe(false);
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
      unsettled: { acme: ["Ann"], partner: ["Ann", "Bo"] },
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

describe("lookUpAssignees with odd keys", () => {
  // Site ids and display names are anyone's to choose: none may be read off Object.prototype.
  const odd = sites.map((s) => (s.id === "acme" ? { ...s, id: "constructor" } : s));

  it("looks up and fails on a site named constructor, and keeps a name __proto__'s ids", async () => {
    const source = new FixtureSource(mockSites, mockLinkTypes);
    vi.spyOn(source, "findUsers").mockImplementation((siteId, name) =>
      siteId === "partner" ? Promise.reject(new Error("503")) : Promise.resolve([{ accountId: `id-${name}`, displayName: name }]),
    );
    const found = await lookUpAssignees(source, odd, ["constructor", "partner"], ["__proto__", "Bo"]);
    expect(Object.keys(found.accounts)).toEqual(["constructor"]);
    const onSite = new Map(Object.entries(new Map(Object.entries(found.accounts)).get("constructor") ?? {}));
    expect(onSite.get("__proto__")).toEqual(["id-__proto__"]);
    expect(onSite.get("Bo")).toEqual(["id-Bo"]);
    expect(found.unsettled.partner).toEqual(["__proto__", "Bo"]);
  });

  it("counts a status on a site named constructor", async () => {
    const source = new FixtureSource(mockSites, mockLinkTypes);
    vi.spyOn(source, "countByJql").mockResolvedValue(3);
    const searches = [{ siteId: "constructor", query: "project = CORE" }];
    expect(await countValues(source, searches, odd, "status", ["To Do"])).toEqual({ "To Do": { n: 3, exact: true } });
    expect(await countValues(source, searches, odd, "assignee", ["Bo"])).toEqual({ Bo: { n: 0, exact: false } });
  });
});

describe("lookUpAssignees on the search's runner", () => {
  it("runs the lookups through the counts' runner, and takes one it skips as unsettled", async () => {
    const source = new FixtureSource(mockSites, mockLinkTypes);
    const find = vi.spyOn(source, "findUsers");
    const ran: string[] = [];
    const run: CountRunner = async (task) => {
      ran.push("task");
      return ran.length === 1 ? null : task();
    };
    const found = await lookUpAssignees(source, sites, ["acme"], ["Priya Raman", "Noor Haddad"], {}, run);
    expect(ran).toHaveLength(2);
    expect(find).toHaveBeenCalledTimes(1);
    expect(found.unsettled).toEqual({ acme: ["Priya Raman"] });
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

describe("countInGroups", () => {
  // A fake search: each value's tickets, and a group counted as the sum of the values its OR names.
  const fake = (counts: Record<string, number>): ((add: string) => Promise<number | null>) =>
    vi.fn((add: string) => Promise.resolve(add.split(" OR ").reduce((n, a) => n + (counts[a.replace(/^\((.*)\)$/, "$1")] ?? 0), 0)));
  const candidates = (n: number): { value: string; add: string }[] =>
    Array.from({ length: n }, (_, i) => ({ value: `v${i}`, add: `a${i}` }));

  it("settles a group counting none in one search, and splits one counting some down to single values", async () => {
    const count = fake({ a3: 2 });
    const out = await countInGroups(count, candidates(8), false);
    expect(Object.fromEntries(out)).toEqual(Object.fromEntries(candidates(8).map((c) => [c.value, c.value === "v3" ? 2 : 0])));
    expect(count).toHaveBeenCalledTimes(7); // 8, 4+4, 2+2, 1+1
  });

  it("groups at most MAX_GROUP values, and leaves what's past its budget uncounted", async () => {
    const count = fake(Object.fromEntries(candidates(MAX_GROUP * 3).map((c) => [c.add, 1])));
    const out = await countInGroups(count, candidates(MAX_GROUP * 3), false);
    expect(count).toHaveBeenCalledTimes(MAX_GROUP_SEARCHES);
    expect(vi.mocked(count).mock.calls.every(([add]) => add.split(" OR ").length <= MAX_GROUP)).toBe(true);
    expect([...out.values()].some((n) => n === null)).toBe(true);
    expect([...out.values()].filter((n) => n !== null).every((n) => n === 1)).toBe(true);
  });

  it("splits a failed group, so one value the site rejects doesn't leave the rest uncounted", async () => {
    // Jira rejects a search naming a status it doesn't have (another site's): a3 here.
    const counts = fake({ a1: 2 });
    const count = vi.fn((add: string) => (add.includes("a3") ? Promise.resolve(null) : counts(add)));
    const out = await countInGroups(count, candidates(4), false);
    expect(Object.fromEntries(out)).toEqual({ v0: 0, v1: 2, v2: 0, v3: null });
    expect(count).toHaveBeenCalledTimes(7); // 4, 2+2, 1+1+1+1
  });

  it("counts each value alone on GitHub, and a failed search as unknown", async () => {
    const count = vi.fn((add: string) => (add === "a1" ? Promise.resolve(null) : Promise.resolve(3)));
    expect([...(await countInGroups(count, candidates(2), true))]).toEqual([
      ["v0", 3],
      ["v1", null],
    ]);
    expect(count.mock.calls.map(([a]) => a)).toEqual(["a0", "a1"]);
  });
});

describe("countValues past the first values", () => {
  it("counts grouped values exactly as the filters do", async () => {
    const source = new FixtureSource(mockSites, mockLinkTypes);
    const site = getOrThrow(new Map(sites.map((s) => [s.id, s])), "acme");
    const query = site.baseJql ?? "";
    const nodes = (await source.fetchByJql("acme", query)).issues.map((i) => issueNode(i, site));
    const filler = Array.from({ length: MAX_COUNTED_VALUES }, (_, i) => `Nope ${i}`);
    const statuses = [...new Set(nodes.map((n) => n.statusName))];
    const counts = await countValues(source, [{ siteId: "acme", query }], sites, "status", [...filler, ...statuses]);
    for (const s of statuses) expect(counts[s], s).toEqual({ n: nodes.filter((n) => n.statusName === s).length, exact: true });
  });
});
