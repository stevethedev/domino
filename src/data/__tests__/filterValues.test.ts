import { describe, expect, it } from "vitest";
import { buildGraph } from "../../graph/buildGraph";
import type { GraphNode } from "../../graph/types";
import { FixtureSource } from "../FixtureSource";
import { fetchFilterValues, MAX_PROJECTS_PER_SITE, mergeFilterValues, projectsNamedIn, projectsToAsk } from "../filterValues";
import type { RawSiteData, RawStatusDef } from "../jiraTypes";
import { mockConfig, mockLinkTypes, mockSites } from "../mockData";

const sites = mockConfig.sites;
const node = (siteId: string, key: string, ghost = false): GraphNode => ({ siteId, key, ghost }) as GraphNode;

describe("projectsToAsk", () => {
  it("asks each Jira site about its tickets' projects, most tickets first, and a GitHub site once", () => {
    const nodes = [node("acme", "WEB-1"), node("acme", "CORE-1"), node("acme", "CORE-2"), node("acme", "OPS-1", true), node("gh", "o/r#1")];
    expect(projectsToAsk(nodes, sites)).toEqual(
      new Map([
        ["acme", ["CORE", "WEB"]],
        ["gh", [""]],
      ]),
    );
  });

  it("then asks a Jira site about the projects its search names", () => {
    const searches = [
      { siteId: "acme", query: "(project in (CORE, web)) AND statusCategory != Done" },
      { siteId: "gh", query: "org:acme project = NOPE" },
    ];
    expect(projectsToAsk([node("acme", "CORE-1")], sites, searches).get("acme")).toEqual(["CORE", "WEB"]);
    expect(projectsToAsk([], sites, searches).has("gh")).toBe(false);
  });

  it("asks about a bounded number of projects per site", () => {
    const nodes = Array.from({ length: MAX_PROJECTS_PER_SITE + 5 }, (_, i) => node("acme", `P${i}-1`));
    expect(projectsToAsk(nodes, sites).get("acme")).toHaveLength(MAX_PROJECTS_PER_SITE);
  });
});

describe("mergeFilterValues", () => {
  it("takes each type and status once, a status in the first category it's seen under, and priorities at their most severe", () => {
    const status = (name: string, key: "new" | "done"): RawStatusDef => ({ id: name, name, statusCategory: { key } });
    const values = mergeFilterValues(
      [
        [{ name: "Bug", statuses: [status("Open", "new"), status("Done", "done")] }],
        [{ name: "Bug", statuses: [status("Open", "done")] }, { name: "Epic" }, { statuses: [{ id: "x", name: "" }] }],
      ],
      [
        {
          siteId: "a",
          issues: [],
          remoteLinks: {},
          linkTypes: [],
          priorities: [
            { id: "1", name: "High" },
            { id: "2", name: "Low" },
          ],
        },
        { siteId: "b", issues: [], remoteLinks: {}, linkTypes: [], priorities: [{ id: "9", name: "Low" }] },
      ],
      [
        {
          siteId: "a",
          users: [
            { accountId: "z", displayName: "Zoe" },
            { accountId: "n", displayName: "Ann" },
          ],
        },
        { siteId: "a", users: [{ accountId: "z2", displayName: "Zoe" }, { displayName: "" }, { displayName: "No id" }] },
        { siteId: "b", users: [{ accountId: "z3", displayName: "Zoe" }] },
      ],
    );
    expect(values).toEqual({
      statuses: [
        { name: "Open", category: "todo" },
        { name: "Done", category: "done" },
      ],
      categories: ["todo", "done"],
      types: ["Bug", "Epic"],
      priorities: [
        { name: "High", rank: 0 },
        { name: "Low", rank: 0 },
      ],
      assignees: ["Ann", "No id", "Zoe"],
      assigneeAccounts: { a: { Zoe: ["z", "z2"], Ann: ["n"] }, b: { Zoe: ["z3"] } },
    });
  });
});

describe("mergeFilterValues, from sites that disagree or answer badly", () => {
  const site = (priorities: unknown): RawSiteData =>
    ({ siteId: "a", issues: [], remoteLinks: {}, linkTypes: [], priorities }) as RawSiteData;

  it("keeps every category a status name is under, though it lists the name once", () => {
    const values = mergeFilterValues(
      [
        [{ name: "Task", statuses: [{ id: "1", name: "Ready", statusCategory: { key: "new" } }] }],
        [{ name: "Task", statuses: [{ id: "2", name: "Ready", statusCategory: { key: "done" } }] }],
      ],
      [],
    );
    expect(values.statuses).toEqual([{ name: "Ready", category: "todo" }]);
    expect(values.categories).toEqual(["todo", "done"]);
  });

  it("skips a priority that isn't one, keeping the rest", () => {
    expect(mergeFilterValues([], [site([null, { id: "1", name: "High" }])]).priorities).toEqual([{ name: "High", rank: 1 }]);
  });
});

describe("fetchFilterValues", () => {
  it("lists the fixtures' types and statuses beyond the tickets searched, leaving out a site that can't answer", async () => {
    const source = new FixtureSource(mockSites, mockLinkTypes);
    const data = [
      { siteId: "acme", issues: mockSites.acme.issues.filter((i) => i.key.startsWith("WEB-")).slice(0, 1), remoteLinks: {}, linkTypes: [] },
    ];
    const nodes = buildGraph({ sites, data }).nodes.filter((n) => !n.ghost);
    const failing = new FixtureSource(mockSites, mockLinkTypes, new Set(["acme"]));
    const values = await fetchFilterValues(source, nodes, data, sites);
    const searchedStatuses = new Set(nodes.map((n) => n.statusName));
    expect(values.statuses.some((s) => !searchedStatuses.has(s.name))).toBe(true);
    expect(values.types.length).toBeGreaterThan(0);
    const searchedAssignees = new Set(nodes.map((n) => n.assigneeName));
    expect(values.assignees.some((a) => !searchedAssignees.has(a))).toBe(true);
    expect(await fetchFilterValues(failing, nodes, data, sites)).toEqual({
      statuses: [],
      categories: [],
      types: [],
      priorities: [],
      assignees: [],
      assigneeAccounts: {},
    });
  });
});

describe("fetchFilterValues, in flight", () => {
  it("asks for the assignable users without waiting on the statuses", async () => {
    const inner = new FixtureSource(mockSites, mockLinkTypes);
    let release = (): void => {};
    const statusesHeld = new Promise<void>((resolve) => {
      release = resolve;
    });
    const asked: string[] = [];
    const source = Object.assign(Object.create(inner) as FixtureSource, {
      fetchProjectStatuses: async (s: string, p: string) => {
        await statusesHeld;
        return inner.fetchProjectStatuses(s, p);
      },
      fetchAssignableUsers: (s: string, p: string) => {
        asked.push(`${s}/${p}`);
        return inner.fetchAssignableUsers(s, p);
      },
    });
    const data = [{ siteId: "acme", issues: mockSites.acme.issues.slice(0, 1), remoteLinks: {}, linkTypes: [] }];
    const nodes = buildGraph({ sites, data }).nodes.filter((n) => !n.ghost);
    const values = fetchFilterValues(source, nodes, data, sites);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(asked.length).toBeGreaterThan(0);
    release();
    expect((await values).assignees.length).toBeGreaterThan(0);
  });
});

describe("projectsNamedIn", () => {
  it("reads project = KEY and project in (...), quoted or not, any case", () => {
    expect(projectsNamedIn('project = "CORE" AND Project IN (web, "PAY_2") OR project=ops')).toEqual(["CORE", "WEB", "PAY_2", "OPS"]);
  });

  it("reads single-quoted keys too, as JQL allows", () => {
    expect(projectsNamedIn("project = 'WEB' AND project in ('CORE', 'PAY')")).toEqual(["WEB", "CORE", "PAY"]);
  });

  it("reads a list past a parenthesis or comma inside a quoted name", () => {
    expect(projectsNamedIn('project in ("Operations (EU)", WEB)')).toEqual(["WEB"]);
    expect(projectsNamedIn("project in ('Ops, EU', CORE, \"a) b\")")).toEqual(["CORE"]);
  });

  it("skips what isn't a key, and other fields that end in project", () => {
    expect(projectsNamedIn('project in ("My Project", 12) AND parentProject = CORE AND project not in (X)')).toEqual([]);
  });

  it("skips a project clause inside a quoted value, in either quotes, escapes included", () => {
    expect(projectsNamedIn('summary ~ "project = CORE" AND project = WEB')).toEqual(["WEB"]);
    expect(projectsNamedIn("text ~ 'a \\' project in (OPS)' AND project in ('PAY')")).toEqual(["PAY"]);
    expect(projectsNamedIn('summary ~ "say \\"project = OPS\\"" AND project = "CORE"')).toEqual(["CORE"]);
  });
});
