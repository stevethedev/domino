import { describe, expect, it, vi } from "vitest";
import { buildGraph, issueNode } from "../../graph/buildGraph";
import { NO_ISSUE_FILTERS, passesIssueFilters } from "../../graph/visible";
import { defined, getOrThrow } from "../../lib/guards";
import { FixtureSource } from "../FixtureSource";
import type { JiraSource } from "../JiraSource";
import type { RawIssue, RawRemoteLink } from "../jiraTypes";
import { mockConfig, mockLinkTypes, mockSites } from "../mockData";
import { isAbortError, MultiSiteLoader, type SiteOutcome } from "../MultiSiteLoader";

const sites = mockConfig.sites;
const selected = sites.filter((s) => mockConfig.defaultSiteIds.includes(s.id));

describe("MultiSiteLoader", () => {
  it("merges JQL results from every selected site using default JQL", async () => {
    const loader = new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes));
    const res = await loader.load({ mode: "jql", jql: "" }, selected, sites);
    expect(res.kind).toBe("ok");
    if (res.kind !== "ok") return;
    expect(res.errors).toEqual([]);
    expect(res.data.map((d) => [d.siteId, d.issues.length])).toEqual([
      ["acme", 17],
      ["partner", 11],
    ]);
  });

  it("ANDs each site's filter onto the query, per site", async () => {
    const seen: string[] = [];
    const inner = new FixtureSource(mockSites, mockLinkTypes);
    const spy: JiraSource = {
      fetchByJql: (s, j, m) => {
        seen.push(`${s}: ${j}`);
        return inner.fetchByJql(s, j, m);
      },
      countByJql: () => Promise.resolve(0),
      fetchByKeys: (s, k, f) => inner.fetchByKeys(s, k, f),
      fetchEpic: (s, k, f) => inner.fetchEpic(s, k, f),
      fetchIssue: (s, k) => inner.fetchIssue(s, k),
      fetchDescription: (s, k) => inner.fetchDescription(s, k),
      fetchRemoteLinks: (s, k) => inner.fetchRemoteLinks(s, k),
      fetchLinkTypes: (s) => inner.fetchLinkTypes(s),
      fetchPriorities: (s) => inner.fetchPriorities(s),
      fetchStatusHistory: (s, ids) => inner.fetchStatusHistory(s, ids),
      fetchStatuses: (s) => inner.fetchStatuses(s),
      fetchProjectStatuses: () => Promise.resolve([]),
      findUsers: () => Promise.resolve([]),
      fetchAssignableUsers: () => Promise.resolve([]),
      fetchMyself: (s) => inner.fetchMyself(s),
    };
    await new MultiSiteLoader(spy).load({ mode: "jql", jql: "statusCategory != Done" }, selected, sites);
    expect(seen.sort()).toEqual([
      "acme: (project in (CORE, WEB)) AND (statusCategory != Done)",
      "partner: (project in (PAY, CORE)) AND (statusCategory != Done)",
    ]);
  });

  it("applies the site filter to epic children and to linked issues, leaving the rest as ghosts", async () => {
    const narrowed = sites.map((s) => (s.id === "acme" ? { ...s, baseJql: "project = CORE" } : s));
    const loader = new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes));
    const res = await loader.load(
      { mode: "epic", siteId: "acme", key: "CORE-1" },
      narrowed.filter((s) => s.id === "acme"),
      narrowed,
    );
    if (res.kind !== "ok") throw new Error("expected ok");
    const g = buildGraph({ sites: narrowed, data: res.data });
    const full = g.nodes
      .filter((n) => !n.ghost)
      .map((n) => n.key)
      .sort();
    // Children in CORE: CORE-10, CORE-11. Their WEB links (WEB-1, WEB-2) fail the filter and stay ghosts,
    // and so aren't expanded further.
    expect(full).toEqual(["CORE-10", "CORE-11"]);
    expect(g.nodes.find((n) => n.key === "WEB-1")).toMatchObject({ ghost: true });
  });

  it("still loads a seed issue the site filter would exclude", async () => {
    const narrowed = sites.map((s) => (s.id === "acme" ? { ...s, baseJql: "project = CORE" } : s));
    const res = await new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes)).load(
      { mode: "seed", siteId: "acme", key: "WEB-2", depth: 1 },
      narrowed.filter((s) => s.id === "acme"),
      narrowed,
    );
    if (res.kind !== "ok") throw new Error("expected ok");
    const full = buildGraph({ sites: narrowed, data: res.data })
      .nodes.filter((n) => !n.ghost)
      .map((n) => n.key)
      .sort();
    expect(full).toEqual(["CORE-11", "CORE-8", "WEB-2"]); // OPS-3 (project OPS) stays a ghost
  });

  it("reports one failing site and still returns the other", async () => {
    const loader = new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes, new Set(["partner"])));
    const res = await loader.load({ mode: "jql", jql: "" }, selected, sites);
    if (res.kind !== "ok") throw new Error("expected ok");
    expect(res.errors).toMatchObject([{ siteId: "partner" }]);
    expect(res.errors[0].message).toContain("Simulated outage");
    expect(res.data.map((d) => d.siteId)).toEqual(["acme"]);
    // The cross-site target on the failed site degrades to a ghost rather than disappearing.
    const g = buildGraph({ sites, data: res.data });
    expect(g.nodes.find((n) => n.uid === "partner:PAY-3")).toMatchObject({ ghost: true });
  });

  it("loads each site's priorities, and a site whose priorities fail still loads", async () => {
    const inner = new FixtureSource(mockSites, mockLinkTypes);
    const source: JiraSource = {
      fetchByJql: (s, j, m) => inner.fetchByJql(s, j, m),
      countByJql: () => Promise.resolve(0),
      fetchByKeys: (s, k, f) => inner.fetchByKeys(s, k, f),
      fetchEpic: (s, k, f) => inner.fetchEpic(s, k, f),
      fetchIssue: (s, k) => inner.fetchIssue(s, k),
      fetchDescription: (s, k) => inner.fetchDescription(s, k),
      fetchRemoteLinks: (s, k) => inner.fetchRemoteLinks(s, k),
      fetchLinkTypes: (s) => inner.fetchLinkTypes(s),
      fetchPriorities: (s) => (s === "partner" ? Promise.reject(new Error("403")) : inner.fetchPriorities(s)),
      fetchStatusHistory: (s, ids) => inner.fetchStatusHistory(s, ids),
      fetchStatuses: (s) => inner.fetchStatuses(s),
      fetchProjectStatuses: () => Promise.resolve([]),
      findUsers: () => Promise.resolve([]),
      fetchAssignableUsers: () => Promise.resolve([]),
      fetchMyself: (s) => inner.fetchMyself(s),
    };
    const res = await new MultiSiteLoader(source).load({ mode: "jql", jql: "" }, selected, sites);
    if (res.kind !== "ok") throw new Error("expected ok");
    expect(res.errors).toEqual([]);
    expect(res.data.map((d) => [d.siteId, d.priorities?.map((p) => p.name)])).toEqual([
      ["acme", ["Highest", "High", "Medium", "Low", "Lowest"]],
      ["partner", []],
    ]);
  });

  it("counts a query over the cap across every site before loading any links", async () => {
    const inner = new FixtureSource(mockSites, mockLinkTypes);
    const remote = vi.spyOn(inner, "fetchRemoteLinks");
    const res = await new MultiSiteLoader(inner, { maxNodes: 20 }).load({ mode: "jql", jql: "" }, selected, sites);
    expect(res).toMatchObject({ kind: "overCap", counted: "matches", count: 28, more: false }); // 17 + 11
    expect(remote).not.toHaveBeenCalled();
  });

  it("searches each site up to the overview limit, and says when one has more", async () => {
    const inner = new FixtureSource(mockSites, mockLinkTypes);
    const search = vi.spyOn(inner, "fetchByJql");
    const res = await new MultiSiteLoader(inner, { maxNodes: 10, maxOverview: 12 }).load({ mode: "jql", jql: "" }, selected, sites);
    // The fixture's count searches too, without a limit; the loader's own searches stop at the limit.
    expect(search.mock.calls.map((c) => c[2]).filter((max) => max !== undefined)).toEqual([13, 13]);
    expect(res).toMatchObject({ kind: "overCap", counted: "matches", count: 12 + 11, more: true, about: 17 + 11 });
  });

  it("leaves the estimate out when a site can't make one", async () => {
    const inner = new FixtureSource(mockSites, mockLinkTypes);
    vi.spyOn(inner, "countByJql").mockRejectedValue(new Error("no count here"));
    const res = await new MultiSiteLoader(inner, { maxNodes: 10, maxOverview: 12 }).load({ mode: "jql", jql: "" }, selected, sites);
    expect(res).toMatchObject({ kind: "overCap", more: true });
    expect(res).not.toHaveProperty("about");
  });

  it("counts the matches as over, not the links, when a site has just one more than both limits", async () => {
    const partner = selected.filter((s) => s.id === "partner"); // 11 tickets
    const res = await new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes), { maxNodes: 10, maxOverview: 10 }).load(
      { mode: "jql", jql: "" },
      partner,
      sites,
    );
    expect(res).toMatchObject({ kind: "overCap", counted: "matches", count: 10, more: true });
  });

  describe("a site whose search stops short of its total, as GitHub's does at 1,000", () => {
    // Partner answers with 5 of its 11 tickets, saying it matched `total` in all.
    const shortOf = (total: number, failSites: ReadonlySet<string> = new Set()): JiraSource => {
      const inner = new FixtureSource(mockSites, mockLinkTypes, failSites);
      return Object.assign(Object.create(inner) as FixtureSource, {
        fetchByJql: async (s: string, j: string, m?: number) => {
          const res = await inner.fetchByJql(s, j, m);
          return s === "partner" ? { issues: res.issues.slice(0, 5), total } : res;
        },
      });
    };

    it("counts the site by its total, so the query is over the limit, and says its search stopped short", async () => {
      const res = await new MultiSiteLoader(shortOf(40), { maxNodes: 20 }).load({ mode: "jql", jql: "" }, selected, sites);
      expect(res).toMatchObject({ kind: "overCap", counted: "matches", count: 17 + 40, more: false, short: true });
    });

    it("says what each site was asked, so the filters can count the values it didn't return", async () => {
      const res = await new MultiSiteLoader(shortOf(40), { maxNodes: 20 }).load({ mode: "jql", jql: "" }, selected, sites);
      expect(res).toMatchObject({
        kind: "overCap",
        searches: [
          { siteId: "acme", query: "project in (CORE, WEB)" },
          { siteId: "partner", query: "project in (PAY, CORE)" },
        ],
      });
    });

    it("loads what it returned when the total fits, saying the site's tickets are incomplete", async () => {
      const res = await new MultiSiteLoader(shortOf(11), { maxNodes: 50 }).load({ mode: "jql", jql: "" }, selected, sites);
      if (res.kind !== "ok") throw new Error("expected ok");
      expect(res.data.find((d) => d.siteId === "partner")?.issues.length).toBeGreaterThanOrEqual(5);
      expect(res.errors).toEqual([
        { siteId: "partner", message: expect.stringContaining("only 5 of the 11") as unknown, incomplete: true },
      ]);
    });

    it("loads what it returned, unnarrowed, when its total fits, as the filters would see only that", async () => {
      const narrow = { ...NO_ISSUE_FILTERS, hiddenCategories: ["done" as const] };
      const res = await new MultiSiteLoader(shortOf(11), { maxNodes: 50 }).load({ mode: "jql", jql: "", narrow }, selected, sites);
      if (res.kind !== "ok") throw new Error("expected ok");
      expect(res.errors).toEqual([
        { siteId: "partner", message: expect.stringContaining("only 5 of the 11") as unknown, incomplete: true },
      ]);
    });

    it("still says it stopped short when its tickets fit but the ones they link to go over", async () => {
      const res = await new MultiSiteLoader(shortOf(6), { maxNodes: 17 + 6 }).load({ mode: "jql", jql: "" }, selected, sites);
      expect(res).toMatchObject({ kind: "overCap", counted: "nodes", short: true });
      // With the searches, so the filters can count the whole query's values on the sites.
      if (res.kind !== "overCap") return;
      expect(res.searches?.map((s) => s.siteId)).toEqual(["acme", "partner"]);
    });

    it("says another site went uncounted when the links go over, so its searches aren't taken for the whole query", async () => {
      const res = await new MultiSiteLoader(shortOf(6, new Set(["acme"])), { maxNodes: 6 }).load({ mode: "jql", jql: "" }, selected, sites);
      expect(res).toMatchObject({ kind: "overCap", counted: "nodes", short: true, uncounted: true });
    });
  });

  it("keeps every ticket a complete search found in the overview, so the filters count what narrowing loads", async () => {
    // Partner's search finds all 11 tickets (one more than the overview limit) and says that's all it matched.
    const inner = new FixtureSource(mockSites, mockLinkTypes);
    const complete: JiraSource = Object.assign(Object.create(inner) as FixtureSource, {
      fetchByJql: async (s: string, j: string, m?: number) => {
        const res = await inner.fetchByJql(s, j, m);
        return s === "partner" ? { issues: res.issues, total: res.issues.length } : res;
      },
    });
    const partner = selected.filter((s) => s.id === "partner");
    const res = await new MultiSiteLoader(complete, { maxNodes: 10, maxOverview: 10 }).load({ mode: "jql", jql: "" }, partner, sites);
    if (res.kind !== "overCap") throw new Error("expected overCap");
    expect(res).toMatchObject({ count: 11, more: false });
    expect(res.overview?.map((d) => d.issues.length)).toEqual([11]);
  });

  it("counts a query over the cap as at least the sites that answered when another site's search fails", async () => {
    const res = await new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes, new Set(["partner"])), { maxNodes: 10 }).load(
      { mode: "jql", jql: "" },
      selected,
      sites,
    );
    expect(res).toMatchObject({
      kind: "overCap",
      counted: "matches",
      count: 17,
      more: true,
      uncounted: true,
      errors: [{ siteId: "partner" }],
    });
    const whole = await new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes), { maxNodes: 10 }).load(
      { mode: "jql", jql: "" },
      selected,
      sites,
    );
    expect(whole).not.toHaveProperty("uncounted");
  });

  it("counts a query over the cap exactly when another site has no query to run", async () => {
    const noFilter = selected.map((s) => (s.id === "partner" ? { ...s, baseJql: undefined } : s));
    const res = await new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes), { maxNodes: 10 }).load(
      { mode: "jql", jql: "" },
      noFilter,
      sites,
    );
    expect(res).toMatchObject({ kind: "overCap", counted: "matches", count: 17, more: false, errors: [{ siteId: "partner" }] });
  });

  it("never searches less than a load can show", async () => {
    const inner = new FixtureSource(mockSites, mockLinkTypes);
    const search = vi.spyOn(inner, "fetchByJql");
    await new MultiSiteLoader(inner, { maxNodes: 50, maxOverview: 5 }).load({ mode: "jql", jql: "" }, selected, sites);
    expect(search.mock.calls.map((c) => c[2])).toEqual([51, 51]);
  });

  it("keeps what a query over the cap found, without links, for the filters to count", async () => {
    const res = await new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes), { maxNodes: 20 }).load(
      { mode: "jql", jql: "" },
      selected,
      sites,
    );
    if (res.kind !== "overCap") throw new Error("expected overCap");
    expect(res.overview?.map((d) => [d.siteId, d.issues.length, Object.keys(d.remoteLinks).length])).toEqual([
      ["acme", 17, 0],
      ["partner", 11, 0],
    ]);
    // Native links too, so building the overview's nodes makes no placeholders or edges for them.
    expect(res.overview?.flatMap((d) => d.issues.filter((i) => i.fields.issuelinks?.length))).toEqual([]);
    expect(res.overview?.[0]?.priorities?.length).toBeGreaterThan(0); // the filter lists priorities in the site's order
  });

  it("loads only the tickets a narrowed query's filters show", async () => {
    const narrow = { ...NO_ISSUE_FILTERS, hiddenCategories: ["done" as const] };
    const all = await new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes), { maxNodes: 20 }).load(
      { mode: "jql", jql: "" },
      selected,
      sites,
    );
    if (all.kind !== "overCap" || !all.overview) throw new Error("expected an overview");
    const open = all.overview.flatMap((d) =>
      d.issues.filter((i) => passesIssueFilters(issueNode(i, getOrThrow(new Map(sites.map((s) => [s.id, s])), d.siteId)), narrow)),
    );
    const res = await new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes)).load(
      { mode: "jql", jql: "", narrow },
      selected,
      sites,
    );
    if (res.kind !== "ok") throw new Error("expected ok");
    expect(res.data.flatMap((d) => d.issues.map((i) => i.key)).sort()).toEqual(open.map((i) => i.key).sort());
    expect(open.length).toBeLessThan(28);
  });

  it("asks a Jira site to leave out only the hidden statuses it spells the same way", async () => {
    const inner = new FixtureSource(mockSites, mockLinkTypes);
    const named: JiraSource = Object.assign(Object.create(inner) as FixtureSource, {
      fetchStatuses: () => Promise.resolve([{ id: "3", name: "In Progress" }]),
    });
    const search = vi.spyOn(named, "fetchByJql");
    const narrow = { ...NO_ISSUE_FILTERS, hiddenStatuses: ["In Progress", "in progress", "Merged"] };
    await new MultiSiteLoader(named).load(
      { mode: "jql", jql: "", narrow },
      selected.filter((s) => s.id === "acme"),
      sites,
    );
    expect(search.mock.calls[0]?.[1]).toBe('(project in (CORE, WEB)) AND (status not in ("In Progress"))');
  });

  it("names no status in a Jira site's search when the site can't list its statuses, and still loads", async () => {
    const inner = new FixtureSource(mockSites, mockLinkTypes);
    const unlisted: JiraSource = Object.assign(Object.create(inner) as FixtureSource, {
      fetchStatuses: () => Promise.reject(new Error("403")),
    });
    const search = vi.spyOn(unlisted, "fetchByJql");
    const narrow = { ...NO_ISSUE_FILTERS, hiddenStatuses: ["In Progress"] };
    const acme = selected.filter((s) => s.id === "acme");
    const res = await new MultiSiteLoader(unlisted).load({ mode: "jql", jql: "", narrow }, acme, sites);
    expect(search.mock.calls[0]?.[1]).toBe("project in (CORE, WEB)");
    expect(res).toMatchObject({ kind: "ok", errors: [] });
  });

  it("searches a site again without the filters' clauses when it rejects them, and filters what it finds", async () => {
    // As Jira answers a status or type it doesn't have (another site's, say): the whole search fails.
    const inner = new FixtureSource(mockSites, mockLinkTypes);
    const strict = Object.assign(Object.create(inner) as FixtureSource, {
      fetchByJql: (s: string, j: string, m?: number) =>
        s === "acme" && j.includes("not in")
          ? Promise.reject(new Error("The value 'Merged' does not exist for the field 'status'."))
          : inner.fetchByJql(s, j, m),
    });
    const narrow = { ...NO_ISSUE_FILTERS, hiddenCategories: ["done" as const] };
    const res = await new MultiSiteLoader(strict).load({ mode: "jql", jql: "", narrow }, selected, sites);
    if (res.kind !== "ok") throw new Error("expected ok");
    expect(res.errors).toEqual([]);
    const acme = res.data.find((d) => d.siteId === "acme")?.issues ?? [];
    expect(acme.length).toBeGreaterThan(0);
    expect(acme.every((i) => i.fields.status?.statusCategory?.key !== "done")).toBe(true);
  });

  it("can't narrow what a site cut short by a filter its search can't express, so the scope stays over the cap", async () => {
    // An assignee with no known account id isn't written into the search (JQL wants ids), so only Domino can drop it.
    const narrow = { ...NO_ISSUE_FILTERS, hiddenAssignees: ["Nobody Here"] };
    const res = await new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes), { maxNodes: 10, maxOverview: 12 }).load(
      { mode: "jql", jql: "", narrow },
      selected,
      sites,
    );
    // At least what the search found, as the filters can't say what the rest would show.
    expect(res).toMatchObject({ kind: "overCap", counted: "matches", count: 12 + 11, more: true, searchedWith: narrow });
  });

  it("asks each site to leave out what the filters hide, so a search cut short can come back complete", async () => {
    // Without links, so what loads is just what the searches find.
    const inner = new FixtureSource(mockSites, mockLinkTypes);
    const unlinked: JiraSource = Object.assign(Object.create(inner) as FixtureSource, {
      fetchByJql: async (s: string, j: string, m?: number) => {
        const res = await inner.fetchByJql(s, j, m);
        return { ...res, issues: res.issues.map((i) => ({ ...i, fields: { ...i.fields, issuelinks: [] } })) };
      },
      fetchRemoteLinks: () => Promise.resolve([]),
    });
    const search = vi.spyOn(unlinked, "fetchByJql");
    const limits = { maxNodes: 14, maxOverview: 14 };
    // Unfiltered, Acme's 17 tickets cut its search short.
    const all = await new MultiSiteLoader(unlinked, limits).load({ mode: "jql", jql: "" }, selected, sites);
    expect(all).toMatchObject({ kind: "overCap", counted: "matches", more: true });
    search.mockClear();
    const narrow = { ...NO_ISSUE_FILTERS, hiddenCategories: ["done" as const, "inprogress" as const] };
    const res = await new MultiSiteLoader(unlinked, limits).load({ mode: "jql", jql: "", narrow }, selected, sites);
    expect(search.mock.calls.map((c) => c[1])).toEqual([
      "(project in (CORE, WEB)) AND (statusCategory not in (3, 4))",
      "(project in (PAY, CORE)) AND (statusCategory not in (3, 4))",
    ]);
    if (res.kind !== "ok") throw new Error(`expected ok, got ${JSON.stringify(res)}`);
    const nodes = buildGraph({ sites, data: res.data }).nodes.filter((n) => !n.ghost);
    expect(nodes.length).toBeGreaterThan(0);
    expect(nodes.every((n) => n.statusCategory === "todo")).toBe(true);
  });

  it("leaves out hidden assignees on the sites whose account ids it was given", async () => {
    const inner = new FixtureSource(mockSites, mockLinkTypes);
    const search = vi.spyOn(inner, "fetchByJql");
    const narrow = { ...NO_ISSUE_FILTERS, hiddenAssignees: ["Priya Raman"] };
    const narrowAccounts = { acme: { "Priya Raman": ["acc-priya-raman"] } };
    const res = await new MultiSiteLoader(inner).load({ mode: "jql", jql: "", narrow, narrowAccounts }, selected, sites);
    expect(search.mock.calls.map((c) => c[1]).slice(0, 2)).toEqual([
      '(project in (CORE, WEB)) AND ((assignee not in ("acc-priya-raman") OR assignee is EMPTY))',
      "project in (PAY, CORE)",
    ]);
    if (res.kind !== "ok") throw new Error(`expected ok, got ${JSON.stringify(res)}`);
    const nodes = buildGraph({ sites, data: res.data }).nodes.filter((n) => !n.ghost);
    expect(nodes.some((n) => n.assigneeName === undefined)).toBe(true);
    expect(nodes.some((n) => n.assigneeName === "Priya Raman")).toBe(false);
  });

  it("says what each site was asked when a search is cut short, so its values can be counted on the whole query", async () => {
    const cut = await new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes), { maxNodes: 10, maxOverview: 10 }).load(
      { mode: "jql", jql: "statusCategory != Done" },
      selected,
      sites,
    );
    expect(cut).toMatchObject({
      kind: "overCap",
      more: true,
      searches: [
        { siteId: "acme", query: "(project in (CORE, WEB)) AND (statusCategory != Done)" },
        { siteId: "partner", query: "(project in (PAY, CORE)) AND (statusCategory != Done)" },
      ],
    });
    const whole = await new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes), { maxNodes: 10 }).load(
      { mode: "jql", jql: "" },
      selected,
      sites,
    );
    expect(whole).toMatchObject({ kind: "overCap", more: false });
    expect(whole).not.toHaveProperty("searches");
  });

  it("refuses to load more than the node cap, counting ghosts", async () => {
    const loader = new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes), { maxNodes: 28 });
    const res = await loader.load({ mode: "jql", jql: "" }, selected, sites);
    expect(res).toMatchObject({ kind: "overCap", counted: "nodes", more: true });
    // The search's tickets fit; the filters can still count and narrow them.
    if (res.kind !== "overCap") return;
    expect(res.overview?.map((d) => d.issues.length)).toEqual([17, 11]);
  });

  it("epic mode loads children plus one hop of link targets as full nodes", async () => {
    const loader = new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes));
    const res = await loader.load({ mode: "epic", siteId: "acme", key: "CORE-1" }, selected, sites);
    if (res.kind !== "ok") throw new Error("expected ok");
    const g = buildGraph({ sites, data: res.data });
    const full = g.nodes
      .filter((n) => !n.ghost)
      .map((n) => n.uid)
      .sort();
    // children: CORE-10, CORE-11, WEB-1, WEB-2; one hop: CORE-8, WEB-5, partner:PAY-3.
    // OPS-3 is linked too, but acme's site filter (project in (CORE, WEB)) keeps it a ghost.
    expect(full).toEqual(["acme:CORE-10", "acme:CORE-11", "acme:CORE-8", "acme:WEB-1", "acme:WEB-2", "acme:WEB-5", "partner:PAY-3"]);
    expect(g.nodes.find((n) => n.uid === "acme:OPS-3")).toMatchObject({ ghost: true });
    expect(g.nodes.find((n) => n.uid === "acme:CORE-7")).toMatchObject({ ghost: true }); // two hops away
  });

  it("seed mode walks BFS to the given depth and only into selected sites", async () => {
    const loader = new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes));
    const acmeOnly = sites.filter((s) => s.id === "acme");
    const res = await loader.load({ mode: "seed", siteId: "acme", key: "CORE-11", depth: 2 }, acmeOnly, sites);
    if (res.kind !== "ok") throw new Error("expected ok");
    const g = buildGraph({ sites, data: res.data });
    expect(
      g.nodes
        .filter((n) => !n.ghost)
        .map((n) => n.uid)
        .sort(),
    ).toEqual(["acme:CORE-10", "acme:CORE-11", "acme:CORE-8", "acme:WEB-1", "acme:WEB-2", "acme:WEB-5"]);
    expect(g.nodes.find((n) => n.uid === "partner:PAY-3")).toMatchObject({ ghost: true });
  });

  it("never runs more than 4 requests per site at once", async () => {
    const inner = new FixtureSource(mockSites, mockLinkTypes);
    const active = new Map<string, number>();
    let peak = 0;
    const slow =
      <T>(siteId: string, fn: () => Promise<T>) =>
      async (): Promise<T> => {
        active.set(siteId, (active.get(siteId) ?? 0) + 1);
        peak = Math.max(peak, getOrThrow(active, siteId));
        await new Promise((r) => setTimeout(r, 2));
        try {
          return await fn();
        } finally {
          active.set(siteId, getOrThrow(active, siteId) - 1);
        }
      };
    const src: JiraSource = {
      fetchByJql: (s, j, m) => slow(s, () => inner.fetchByJql(s, j, m))(),
      countByJql: () => Promise.resolve(0),
      fetchByKeys: (s, k, f) => slow(s, () => inner.fetchByKeys(s, k, f))(),
      fetchEpic: (s, k) => slow(s, () => inner.fetchEpic(s, k))(),
      fetchIssue: (s, k) => slow(s, () => inner.fetchIssue(s, k))(),
      fetchDescription: (s, k) => slow(s, () => inner.fetchDescription(s, k))(),
      fetchRemoteLinks: (s, k) => slow(s, () => inner.fetchRemoteLinks(s, k))(),
      fetchLinkTypes: (s) => slow(s, () => inner.fetchLinkTypes(s))(),
      fetchPriorities: (s) => slow(s, () => inner.fetchPriorities(s))(),
      fetchStatusHistory: (s, ids) => slow(s, () => inner.fetchStatusHistory(s, ids))(),
      fetchStatuses: (s) => slow(s, () => inner.fetchStatuses(s))(),
      fetchProjectStatuses: () => Promise.resolve([]),
      findUsers: () => Promise.resolve([]),
      fetchAssignableUsers: () => Promise.resolve([]),
      fetchMyself: (s) => slow(s, () => inner.fetchMyself(s))(),
    };
    await new MultiSiteLoader(src).load({ mode: "jql", jql: "" }, selected, sites);
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
  });
});

/** A JiraSource over the fixtures that calls `onCall` before each request. */
function watched(onCall: () => void, failSites: ReadonlySet<string> = new Set()): JiraSource {
  const inner = new FixtureSource(mockSites, mockLinkTypes, failSites);
  const via =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> => {
      onCall();
      return fn(...args);
    };
  return {
    fetchByJql: via((s, j, m) => inner.fetchByJql(s, j, m)),
    countByJql: () => Promise.resolve(0),
    fetchByKeys: via((s, k, f) => inner.fetchByKeys(s, k, f)),
    fetchEpic: via((s, k, f) => inner.fetchEpic(s, k, f)),
    fetchIssue: via((s, k) => inner.fetchIssue(s, k)),
    fetchDescription: via((s, k) => inner.fetchDescription(s, k)),
    fetchRemoteLinks: via((s, k) => inner.fetchRemoteLinks(s, k)),
    fetchLinkTypes: via((s) => inner.fetchLinkTypes(s)),
    fetchPriorities: via((s) => inner.fetchPriorities(s)),
    fetchStatusHistory: via((s, ids) => inner.fetchStatusHistory(s, ids)),
    fetchStatuses: via((s) => inner.fetchStatuses(s)),
    fetchProjectStatuses: () => Promise.resolve([]),
    findUsers: () => Promise.resolve([]),
    fetchAssignableUsers: () => Promise.resolve([]),
    fetchMyself: via((s) => inner.fetchMyself(s)),
  };
}

describe("MultiSiteLoader progress", () => {
  const progress = (): { events: [string, SiteOutcome][]; onSiteDone: (siteId: string, outcome: SiteOutcome) => void } => {
    const events: [string, SiteOutcome][] = [];
    return { events, onSiteDone: (siteId, outcome) => events.push([siteId, outcome]) };
  };

  it("reports each site once as it finishes a JQL load", async () => {
    const { events, onSiteDone } = progress();
    await new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes)).load({ mode: "jql", jql: "" }, selected, sites, { onSiteDone });
    expect(events.sort()).toEqual([
      ["acme", "loaded"],
      ["partner", "loaded"],
    ]);
  });

  it("reports a failing site as failed as soon as it fails", async () => {
    const { events, onSiteDone } = progress();
    const loader = new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes, new Set(["partner"])));
    await loader.load({ mode: "jql", jql: "" }, selected, sites, { onSiteDone });
    expect(events.sort()).toEqual([
      ["acme", "loaded"],
      ["partner", "failed"],
    ]);
  });

  it("reports sites of an epic load once the expansion across sites is done", async () => {
    let requests = 0;
    const doneAt: number[] = [];
    const loader = new MultiSiteLoader(watched(() => requests++));
    await loader.load({ mode: "epic", siteId: "acme", key: "CORE-1" }, selected, sites, {
      onSiteDone: () => doneAt.push(requests),
    });
    expect(doneAt).toHaveLength(2);
    expect(doneAt.every((n) => n === requests)).toBe(true); // no request was made after any report
  });

  it("reports no site as loaded when the load goes over the cap", async () => {
    const { events, onSiteDone } = progress();
    const res = await new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes), { maxNodes: 3 }).load(
      { mode: "jql", jql: "" },
      selected,
      sites,
      { onSiteDone },
    );
    expect(res.kind).toBe("overCap");
    expect(events.filter(([, outcome]) => outcome === "loaded").length).toBeLessThan(selected.length);
  });

  it("never fails a load because the progress callback throws", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes)).load({ mode: "jql", jql: "" }, selected, sites, {
      onSiteDone: () => {
        throw new Error("UI bug");
      },
    });
    quiet.mockRestore();
    expect(res.kind).toBe("ok");
  });
});

describe("MultiSiteLoader cancellation", () => {
  it("starts no more requests once aborted, and rejects with an AbortError", async () => {
    const controller = new AbortController();
    let afterAbort = 0;
    const watchedSource = watched(() => {
      if (controller.signal.aborted) afterAbort++;
    });
    const events: [string, SiteOutcome][] = [];
    // Abort while the first search is in flight: the rest of the load must not start.
    const source: JiraSource = {
      ...watchedSource,
      fetchByJql: (s, j, m) => {
        const inFlight = watchedSource.fetchByJql(s, j, m);
        controller.abort();
        return inFlight;
      },
    };
    const loading = new MultiSiteLoader(source).load({ mode: "jql", jql: "" }, selected, sites, {
      signal: controller.signal,
      onSiteDone: (siteId, outcome) => events.push([siteId, outcome]),
    });
    await expect(loading).rejects.toSatisfy(isAbortError);
    expect(afterAbort).toBe(0);
    expect(events.filter(([, outcome]) => outcome === "failed")).toEqual([]); // an abort isn't a site failure
  });

  it("rejects right away when the signal is already aborted", async () => {
    let requests = 0;
    const loading = new MultiSiteLoader(watched(() => requests++)).load({ mode: "jql", jql: "" }, selected, sites, {
      signal: AbortSignal.abort(),
    });
    await expect(loading).rejects.toSatisfy(isAbortError);
    expect(requests).toBe(0);
  });
});

describe("MultiSiteLoader with several sites on one address", () => {
  // One Jira instance, split into a site per project.
  const core = {
    ...defined(
      sites.find((s) => s.id === "acme"),
      "acme site",
    ),
    id: "core",
    baseJql: "project = CORE",
  };
  const web = { ...core, id: "web", baseJql: "project = WEB" };
  const issue = (key: string, links: { blocks: string }[] = []): RawIssue => ({
    id: key,
    key,
    fields: {
      summary: key,
      issuetype: { name: "Story" },
      status: { name: "To Do", statusCategory: { key: "new" as const, name: "To Do" } },
      assignee: null,
      issuelinks: links.map((l, i) => ({
        id: `${key}-${i}`,
        type: mockLinkTypes[0],
        outwardIssue: { id: l.blocks, key: l.blocks, fields: { summary: l.blocks } },
      })),
    },
  });
  // Each site's fixture holds the whole instance: the site filter is what keeps them apart.
  const instance = { issues: [issue("CORE-1", [{ blocks: "WEB-2" }]), issue("WEB-2")], remoteLinks: {} };

  it("loads a URL-linked ticket on the site it came from when that site covers it", async () => {
    const all = { ...core, id: "all", baseJql: "" };
    const linked = {
      issues: [issue("WEB-1"), issue("CORE-1")],
      remoteLinks: { "WEB-1": [{ id: 1, relationship: "blocks", object: { url: "https://acme.atlassian.net/browse/CORE-1" } }] },
    };
    const loader = new MultiSiteLoader(new FixtureSource({ all: linked }, mockLinkTypes));
    // `core` names CORE but isn't selected: `all` covers CORE-1, so it loads there.
    const res = await loader.load({ mode: "seed", siteId: "all", key: "WEB-1", depth: 1 }, [all], [all, core]);
    if (res.kind !== "ok") throw new Error("expected ok");
    expect(res.data.map((d) => [d.siteId, d.issues.map((i) => i.key)])).toEqual([["all", ["WEB-1", "CORE-1"]]]);
  });

  it("doesn't fetch a renamed repo's old key from a sibling when the site already has the ticket under it", async () => {
    const gh = { ...core, kind: "github" as const, baseUrl: "https://github.com", auth: { type: "githubToken" as const, secretRef: "T" } };
    const hedge = { ...gh, id: "hedge", baseJql: "org:hedge-lang" };
    const old = { ...gh, id: "old", baseJql: "org:old-org" };
    const renamed: RawIssue = { ...issue("hedge-lang/x#1"), aliases: ["old-org/x#1"] };
    renamed.fields.issuelinks = [
      { id: "self", type: mockLinkTypes[0], outwardIssue: { id: "old-org/x#1", key: "old-org/x#1", fields: { summary: "x" } } },
    ];
    const inner = new FixtureSource({ hedge: { issues: [renamed], remoteLinks: {} }, old: { issues: [], remoteLinks: {} } }, mockLinkTypes);
    const asked: string[] = [];
    const source: JiraSource = {
      fetchByJql: (s, j, m) => inner.fetchByJql(s, j, m),
      countByJql: () => Promise.resolve(0),
      fetchByKeys: (s, k) => {
        asked.push(`${s}: ${k.join(",")}`);
        return Promise.resolve([]);
      },
      fetchEpic: (s, k, f) => inner.fetchEpic(s, k, f),
      fetchIssue: (s, k) => inner.fetchIssue(s, k),
      fetchDescription: (s, k) => inner.fetchDescription(s, k),
      fetchRemoteLinks: (s, k) => inner.fetchRemoteLinks(s, k),
      fetchLinkTypes: (s) => inner.fetchLinkTypes(s),
      fetchPriorities: (s) => inner.fetchPriorities(s),
      fetchStatusHistory: (s, ids) => inner.fetchStatusHistory(s, ids),
      fetchStatuses: (s) => inner.fetchStatuses(s),
      fetchProjectStatuses: () => Promise.resolve([]),
      findUsers: () => Promise.resolve([]),
      fetchAssignableUsers: () => Promise.resolve([]),
      fetchMyself: (s) => inner.fetchMyself(s),
    };
    await new MultiSiteLoader(source).load({ mode: "seed", siteId: "hedge", key: "hedge-lang/x#1", depth: 1 }, [hedge, old], [hedge, old]);
    expect(asked).toEqual([]);
  });

  it("loads a ticket asked for by a renamed repo's old name on the sibling site that covers its new name", async () => {
    const gh = { ...core, kind: "github" as const, baseUrl: "https://github.com", auth: { type: "githubToken" as const, secretRef: "T" } };
    const hedge = { ...gh, id: "hedge", baseJql: "org:hedge-lang" };
    const old = { ...gh, id: "old", baseJql: "org:old-org" };
    // A Jira ticket links to the issue by its old URL; GitHub answers under the new name.
    const linkedByUrl = {
      issues: [issue("CORE-1")],
      remoteLinks: { "CORE-1": [{ id: 1, relationship: "relates to", object: { url: "https://github.com/old-org/x/issues/1" } }] },
    };
    const inner = new FixtureSource({ core: linkedByUrl }, mockLinkTypes);
    const renamed: RawIssue = { ...issue("hedge-lang/x#1"), aliases: ["old-org/x#1"] };
    const asked: string[] = [];
    const source: JiraSource = {
      fetchByJql: (s, j, m) => inner.fetchByJql(s, j, m),
      countByJql: () => Promise.resolve(0),
      fetchByKeys: (s, k) => {
        asked.push(`${s}: ${k.join(",")}`);
        return Promise.resolve(s === "old" ? [renamed] : s === "hedge" ? [issue("hedge-lang/x#1")] : []);
      },
      fetchEpic: (s, k, f) => inner.fetchEpic(s, k, f),
      fetchIssue: (s, k) => inner.fetchIssue(s, k),
      fetchDescription: (s, k) => inner.fetchDescription(s, k),
      fetchRemoteLinks: (s, k) => (s === "core" ? inner.fetchRemoteLinks(s, k) : Promise.resolve([])),
      fetchLinkTypes: (s) => inner.fetchLinkTypes(s),
      fetchPriorities: (s) => inner.fetchPriorities(s),
      fetchStatusHistory: (s, ids) => inner.fetchStatusHistory(s, ids),
      fetchStatuses: (s) => inner.fetchStatuses(s),
      fetchProjectStatuses: () => Promise.resolve([]),
      findUsers: () => Promise.resolve([]),
      fetchAssignableUsers: () => Promise.resolve([]),
      fetchMyself: (s) => inner.fetchMyself(s),
    };
    const sites = [core, old, hedge];
    const res = await new MultiSiteLoader(source).load({ mode: "seed", siteId: "core", key: "CORE-1", depth: 1 }, sites, sites);
    if (res.kind !== "ok") throw new Error("expected ok");
    // Asked again through hedge, whose copy may be from an earlier load.
    expect(asked).toEqual(["old: old-org/x#1", "hedge: hedge-lang/x#1"]);
    expect(res.data.map((d) => [d.siteId, d.issues.map((i) => i.key)])).toEqual([
      ["core", ["CORE-1"]],
      ["old", []],
      ["hedge", ["hedge-lang/x#1"]],
    ]);
  });

  it("reports a failure loading a renamed ticket against the site it moved to, not the one that asked", async () => {
    const gh = { ...core, kind: "github" as const, baseUrl: "https://github.com", auth: { type: "githubToken" as const, secretRef: "T" } };
    const hedge = { ...gh, id: "hedge", baseJql: "org:hedge-lang" };
    const old = { ...gh, id: "old", baseJql: "org:old-org" };
    const linkedByUrl = {
      issues: [issue("CORE-1")],
      remoteLinks: { "CORE-1": [{ id: 1, relationship: "relates to", object: { url: "https://github.com/old-org/x/issues/1" } }] },
    };
    const inner = new FixtureSource({ core: linkedByUrl }, mockLinkTypes);
    const source: JiraSource = {
      fetchByJql: (s, j, m) => inner.fetchByJql(s, j, m),
      countByJql: () => Promise.resolve(0),
      fetchByKeys: (s) =>
        Promise.resolve(s === "core" ? [] : [{ ...issue("hedge-lang/x#1"), ...(s === "old" ? { aliases: ["old-org/x#1"] } : {}) }]),
      fetchEpic: (s, k, f) => inner.fetchEpic(s, k, f),
      fetchIssue: (s, k) => inner.fetchIssue(s, k),
      fetchDescription: (s, k) => inner.fetchDescription(s, k),
      fetchRemoteLinks: (s, k) => (s === "core" ? inner.fetchRemoteLinks(s, k) : Promise.reject(new Error(`${s} is down`))),
      fetchLinkTypes: (s) => inner.fetchLinkTypes(s),
      fetchPriorities: (s) => inner.fetchPriorities(s),
      fetchStatusHistory: (s, ids) => inner.fetchStatusHistory(s, ids),
      fetchStatuses: (s) => inner.fetchStatuses(s),
      fetchProjectStatuses: () => Promise.resolve([]),
      findUsers: () => Promise.resolve([]),
      fetchAssignableUsers: () => Promise.resolve([]),
      fetchMyself: (s) => inner.fetchMyself(s),
    };
    const sites = [core, old, hedge];
    const done: [string, SiteOutcome][] = [];
    const res = await new MultiSiteLoader(source).load({ mode: "seed", siteId: "core", key: "CORE-1", depth: 1 }, sites, sites, {
      onSiteDone: (id, outcome) => done.push([id, outcome]),
    });
    expect(res.errors).toEqual([{ siteId: "hedge", message: "hedge is down" }]);
    expect(done.sort()).toEqual([
      ["core", "loaded"],
      ["hedge", "failed"],
      ["old", "loaded"],
    ]);
  });

  it("loads its own copy of a ticket an overlapping sibling already has", async () => {
    const all = { ...core, id: "all", baseJql: "" };
    const loop = { issues: [issue("CORE-1", [{ blocks: "WEB-2" }]), issue("WEB-2", [{ blocks: "CORE-1" }])], remoteLinks: {} };
    const loader = new MultiSiteLoader(new FixtureSource({ core: loop, all: loop }, mockLinkTypes));
    // core:CORE-1 -> all:WEB-2 (core doesn't cover WEB) -> all:CORE-1 (all covers everything).
    const res = await loader.load({ mode: "seed", siteId: "core", key: "CORE-1", depth: 2 }, [core, all], [core, all]);
    if (res.kind !== "ok") throw new Error("expected ok");
    expect(res.data.map((d) => [d.siteId, d.issues.map((i) => i.key).sort()])).toEqual([
      ["core", ["CORE-1"]],
      ["all", ["CORE-1", "WEB-2"]],
    ]);
  });

  // A source for renamed-repo walks: `renamed` answers any GitHub lookup, `core` holds CORE-1.
  const renamedSource = (renamed: RawIssue, remote: Record<string, string>, asked: string[] = []): JiraSource => {
    const inner = new FixtureSource({ core: { issues: [issue("CORE-1")], remoteLinks: {} } }, mockLinkTypes);
    return {
      fetchByJql: (s, j, m) => inner.fetchByJql(s, j, m),
      countByJql: () => Promise.resolve(0),
      fetchByKeys: (s, k) => {
        asked.push(`${s}: ${k.join(",")}`);
        return s === "core" ? inner.fetchByKeys(s, k) : Promise.resolve([renamed]);
      },
      fetchEpic: (s, k, f) => inner.fetchEpic(s, k, f),
      fetchIssue: (s, k) => (s === "core" ? inner.fetchIssue(s, k) : Promise.resolve(renamed)),
      fetchDescription: (s, k) => inner.fetchDescription(s, k),
      fetchRemoteLinks: (_s, k) =>
        Promise.resolve(remote[k] ? [{ id: 1, relationship: "relates to", object: { url: defined(remote[k], "url") } }] : []),
      fetchLinkTypes: (s) => inner.fetchLinkTypes(s),
      fetchPriorities: (s) => inner.fetchPriorities(s),
      fetchStatusHistory: (s, ids) => inner.fetchStatusHistory(s, ids),
      fetchStatuses: (s) => inner.fetchStatuses(s),
      fetchProjectStatuses: () => Promise.resolve([]),
      findUsers: () => Promise.resolve([]),
      fetchAssignableUsers: () => Promise.resolve([]),
      fetchMyself: (s) => inner.fetchMyself(s),
    };
  };

  it("loads its own copy of a renamed ticket a sibling has under the old name when its filter covers the new one", async () => {
    const gh = { ...core, kind: "github" as const, baseUrl: "https://github.com", auth: { type: "githubToken" as const, secretRef: "T" } };
    const all = { ...gh, id: "all", baseJql: "" };
    const acme = { ...gh, id: "acme", baseJql: "org:acme" };
    const renamed: RawIssue = { ...issue("acme/new#1"), aliases: ["acme/old#1"] };
    const asked: string[] = [];
    const source = renamedSource(
      renamed,
      { "acme/new#1": "https://acme.atlassian.net/browse/CORE-1", "CORE-1": "https://github.com/acme/old/issues/1" },
      asked,
    );
    // all:acme/new#1 (asked for as acme/old#1) -> core:CORE-1 -> the old URL, which goes to `acme` (it names the owner).
    const sites = [all, acme, core];
    const res = await new MultiSiteLoader(source).load({ mode: "seed", siteId: "all", key: "acme/old#1", depth: 2 }, sites, sites);
    if (res.kind !== "ok") throw new Error("expected ok");
    expect(asked).toContain("acme: acme/old#1");
  });

  it("counts a link to a renamed ticket through an unselected site as the ticket a selected sibling loaded", async () => {
    const gh = { ...core, kind: "github" as const, baseUrl: "https://github.com", auth: { type: "githubToken" as const, secretRef: "T" } };
    const hedge = { ...gh, id: "hedge", baseJql: "org:hedge-lang" };
    const old = { ...gh, id: "old", baseJql: "org:old-org" };
    const renamed: RawIssue = { ...issue("hedge-lang/x#1"), aliases: ["old-org/x#1"] };
    const source = renamedSource(renamed, {
      "hedge-lang/x#1": "https://acme.atlassian.net/browse/CORE-1",
      "CORE-1": "https://github.com/old-org/x/issues/1",
    });
    // Two cards: hedge-lang/x#1 and CORE-1, whose link back by the old URL goes through unselected `old`.
    const res = await new MultiSiteLoader(source, { maxNodes: 2 }).load(
      { mode: "seed", siteId: "hedge", key: "old-org/x#1", depth: 1 },
      [hedge, core],
      [hedge, core, old],
    );
    expect(res.kind).toBe("ok");
  });

  it("asks a renamed ticket's home site for it again, so its links aren't from that site's copy of an earlier load", async () => {
    const gh = { ...core, kind: "github" as const, baseUrl: "https://github.com", auth: { type: "githubToken" as const, secretRef: "T" } };
    const hedge = { ...gh, id: "hedge", baseJql: "org:hedge-lang" };
    const old = { ...gh, id: "old", baseJql: "org:old-org" };
    const linkedByUrl = {
      issues: [issue("CORE-1")],
      remoteLinks: { "CORE-1": [{ id: 1, relationship: "relates to", object: { url: "https://github.com/old-org/x/issues/1" } }] },
    };
    const inner = new FixtureSource({ core: linkedByUrl }, mockLinkTypes);
    const link = (key: string): RawRemoteLink[] => [
      { id: 1, relationship: "relates to", object: { url: `https://acme.atlassian.net/browse/${key}` } },
    ];
    // Like GitHubSource: links come from the copy a site last fetched, and hedge's is from an earlier load.
    let hedgeLinksTo = "CORE-1";
    const source: JiraSource = {
      fetchByJql: (s, j, m) => inner.fetchByJql(s, j, m),
      countByJql: () => Promise.resolve(0),
      fetchByKeys: (s) => {
        if (s === "hedge") hedgeLinksTo = "CORE-2";
        return Promise.resolve(s === "core" ? [] : [{ ...issue("hedge-lang/x#1"), ...(s === "old" ? { aliases: ["old-org/x#1"] } : {}) }]);
      },
      fetchEpic: (s, k, f) => inner.fetchEpic(s, k, f),
      fetchIssue: (s, k) => inner.fetchIssue(s, k),
      fetchDescription: (s, k) => inner.fetchDescription(s, k),
      fetchRemoteLinks: (s, k) => (s === "core" ? inner.fetchRemoteLinks(s, k) : Promise.resolve(link(hedgeLinksTo))),
      fetchLinkTypes: (s) => inner.fetchLinkTypes(s),
      fetchPriorities: (s) => inner.fetchPriorities(s),
      fetchStatusHistory: (s, ids) => inner.fetchStatusHistory(s, ids),
      fetchStatuses: (s) => inner.fetchStatuses(s),
      fetchProjectStatuses: () => Promise.resolve([]),
      findUsers: () => Promise.resolve([]),
      fetchAssignableUsers: () => Promise.resolve([]),
      fetchMyself: (s) => inner.fetchMyself(s),
    };
    const sites = [core, old, hedge];
    const res = await new MultiSiteLoader(source).load({ mode: "seed", siteId: "core", key: "CORE-1", depth: 1 }, sites, sites);
    if (res.kind !== "ok") throw new Error("expected ok");
    const home = defined(
      res.data.find((d) => d.siteId === "hedge"),
      "hedge data",
    );
    expect(home.issues.map((i) => [i.key, i.aliases])).toEqual([["hedge-lang/x#1", ["old-org/x#1"]]]);
    expect(home.remoteLinks["hedge-lang/x#1"]?.map((l) => l.object.url)).toEqual(["https://acme.atlassian.net/browse/CORE-2"]);
  });

  it("keeps every old name a batch asked for a renamed ticket under when it moves", async () => {
    const gh = { ...core, kind: "github" as const, baseUrl: "https://github.com", auth: { type: "githubToken" as const, secretRef: "T" } };
    const hedge = { ...gh, id: "hedge", baseJql: "org:hedge-lang" };
    const old = { ...gh, id: "old", baseJql: "org:old-org" };
    const url = (repo: string): RawRemoteLink => ({
      id: 1,
      relationship: "relates to",
      object: { url: `https://github.com/old-org/${repo}/issues/1` },
    });
    const inner = new FixtureSource(
      { core: { issues: [issue("CORE-1")], remoteLinks: { "CORE-1": [url("a"), url("b")] } } },
      mockLinkTypes,
    );
    const asNew = (aliases?: string[]): RawIssue => ({ ...issue("hedge-lang/x#1"), ...(aliases ? { aliases } : {}) });
    const source: JiraSource = {
      fetchByJql: (s, j, m) => inner.fetchByJql(s, j, m),
      // Both old names (the repo was renamed twice) answer, in one batch, as the same ticket.
      countByJql: () => Promise.resolve(0),
      fetchByKeys: (s) => Promise.resolve(s === "old" ? [asNew(["old-org/a#1"]), asNew(["old-org/b#1"])] : s === "hedge" ? [asNew()] : []),
      fetchEpic: (s, k, f) => inner.fetchEpic(s, k, f),
      fetchIssue: (s, k) => inner.fetchIssue(s, k),
      fetchDescription: (s, k) => inner.fetchDescription(s, k),
      fetchRemoteLinks: (s, k) => (s === "core" ? inner.fetchRemoteLinks(s, k) : Promise.resolve([])),
      fetchLinkTypes: (s) => inner.fetchLinkTypes(s),
      fetchPriorities: (s) => inner.fetchPriorities(s),
      fetchStatusHistory: (s, ids) => inner.fetchStatusHistory(s, ids),
      fetchStatuses: (s) => inner.fetchStatuses(s),
      fetchProjectStatuses: () => Promise.resolve([]),
      findUsers: () => Promise.resolve([]),
      fetchAssignableUsers: () => Promise.resolve([]),
      fetchMyself: (s) => inner.fetchMyself(s),
    };
    const sites = [core, old, hedge];
    const res = await new MultiSiteLoader(source).load({ mode: "seed", siteId: "core", key: "CORE-1", depth: 1 }, sites, sites);
    if (res.kind !== "ok") throw new Error("expected ok");
    const home = defined(
      res.data.find((d) => d.siteId === "hedge"),
      "hedge data",
    );
    expect(home.issues.map((i) => [i.key, [...(i.aliases ?? [])].sort()])).toEqual([["hedge-lang/x#1", ["old-org/a#1", "old-org/b#1"]]]);
  });

  it("drops a renamed ticket no selected site covers, leaving its link a placeholder", async () => {
    const gh = { ...core, kind: "github" as const, baseUrl: "https://github.com", auth: { type: "githubToken" as const, secretRef: "T" } };
    const old = { ...gh, id: "old", baseJql: "org:old-org" };
    const linkedByUrl = {
      issues: [issue("CORE-1")],
      remoteLinks: { "CORE-1": [{ id: 1, relationship: "relates to", object: { url: "https://github.com/old-org/x/issues/1" } }] },
    };
    const inner = new FixtureSource({ core: linkedByUrl }, mockLinkTypes);
    const source: JiraSource = {
      fetchByJql: (s, j, m) => inner.fetchByJql(s, j, m),
      countByJql: () => Promise.resolve(0),
      fetchByKeys: () => Promise.resolve([{ ...issue("hedge-lang/x#1"), aliases: ["old-org/x#1"] }]),
      fetchEpic: (s, k, f) => inner.fetchEpic(s, k, f),
      fetchIssue: (s, k) => inner.fetchIssue(s, k),
      fetchDescription: (s, k) => inner.fetchDescription(s, k),
      fetchRemoteLinks: (s, k) => (s === "core" ? inner.fetchRemoteLinks(s, k) : Promise.resolve([])),
      fetchLinkTypes: (s) => inner.fetchLinkTypes(s),
      fetchPriorities: (s) => inner.fetchPriorities(s),
      fetchStatusHistory: (s, ids) => inner.fetchStatusHistory(s, ids),
      fetchStatuses: (s) => inner.fetchStatuses(s),
      fetchProjectStatuses: () => Promise.resolve([]),
      findUsers: () => Promise.resolve([]),
      fetchAssignableUsers: () => Promise.resolve([]),
      fetchMyself: (s) => inner.fetchMyself(s),
    };
    const res = await new MultiSiteLoader(source).load({ mode: "seed", siteId: "core", key: "CORE-1", depth: 1 }, [core, old], [core, old]);
    if (res.kind !== "ok") throw new Error("expected ok");
    expect(res.data.map((d) => [d.siteId, d.issues.map((i) => i.key)])).toEqual([
      ["core", ["CORE-1"]],
      ["old", []],
    ]);
  });

  it("loads a linked ticket on the site whose filter covers it", async () => {
    const loader = new MultiSiteLoader(new FixtureSource({ core: instance, web: instance }, mockLinkTypes));
    const res = await loader.load({ mode: "seed", siteId: "core", key: "CORE-1", depth: 1 }, [core, web], [core, web]);
    if (res.kind !== "ok") throw new Error("expected ok");
    expect(res.data.map((d) => [d.siteId, d.issues.map((i) => i.key)])).toEqual([
      ["core", ["CORE-1"]],
      ["web", ["WEB-2"]],
    ]);
  });
});
