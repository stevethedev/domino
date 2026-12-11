import { describe, expect, it } from "vitest";
import { buildGraph } from "../../graph/buildGraph";
import { defined } from "../../lib/guards";
import { FixtureSource } from "../FixtureSource";
import { combineJql, presetById } from "../jqlPresets";
import { mockConfig, mockLinkTypes, mockSites } from "../mockData";
import type { RawIssue } from "../jiraTypes";
import { matchesMockJql, parseMockJql, splitTopLevelAnd } from "../mockJql";
import { MultiSiteLoader } from "../MultiSiteLoader";

describe("combineJql", () => {
  it("ANDs the filter onto the base and keeps ORDER BY last", () => {
    expect(combineJql("project = CHANGE ORDER BY rank", "statusCategory != Done")).toBe(
      "(project = CHANGE) AND (statusCategory != Done) ORDER BY rank",
    );
    expect(combineJql("", "statusCategory != Done")).toBe("statusCategory != Done");
    expect(combineJql("project = A", "")).toBe("project = A");
    // Only an ORDER BY outside quoted text, where an escaped quote doesn't end the string.
    expect(combineJql("project = A", 'summary ~ "please order by rank"')).toBe('(project = A) AND (summary ~ "please order by rank")');
    expect(combineJql("", 'summary ~ "a \\" order by x" ORDER BY rank')).toBe('summary ~ "a \\" order by x" ORDER BY rank');
    // A single-quoted string too, where a double quote is just a character.
    expect(combineJql("project = A", `status = 'Needs 12" bolt' ORDER BY updated`)).toBe(
      `(project = A) AND (status = 'Needs 12" bolt') ORDER BY updated`,
    );
    expect(combineJql("project = A", "summary ~ 'please order by rank'")).toBe("(project = A) AND (summary ~ 'please order by rank')");
    expect(combineJql("project = A", 'summary ~ "a \\" order by x" ORDER BY rank')).toBe(
      '(project = A) AND (summary ~ "a \\" order by x") ORDER BY rank',
    );
    expect(combineJql("ORDER BY rank", "")).toBe("ORDER BY rank");
  });

  it("keeps the site filter binding when the query uses OR", () => {
    // Unparenthesized, this would be ((project = A) AND x = 1) OR y = 2 — y leaking across the whole site.
    expect(combineJql("project = A", "x = 1 OR y = 2")).toBe("(project = A) AND (x = 1 OR y = 2)");
  });

  it("lets the query's ORDER BY win and never nests ORDER BY in parentheses", () => {
    expect(combineJql("project = A ORDER BY rank", "x = 1 ORDER BY updated DESC")).toBe("(project = A) AND (x = 1) ORDER BY updated DESC");
  });
});

describe("mock JQL", () => {
  it("splits only on top-level AND", () => {
    expect(splitTopLevelAnd('(project = A AND key in (A-1)) AND issueLinkType in (blocks, "is blocked by")')).toEqual([
      "project = A",
      "key in (A-1)",
      'issueLinkType in (blocks, "is blocked by")',
    ]);
  });

  it("splits a value list only on commas outside quotes", () => {
    // An escaped quote doesn't end the string, so the clause after it stays its own.
    expect(parseMockJql('project = CORE AND status not in ("Needs \\"review") AND priority = High')).toHaveLength(3);
    expect(splitTopLevelAnd('(status = "a \\")") AND priority = High')).toEqual(['status = "a \\")"', "priority = High"]);
    expect(parseMockJql('status = "a \\" or b"')).toEqual([{ field: "status", negate: false, values: ['a " or b'] }]);
    expect(parseMockJql('status not in ("Ready, waiting", "Say \\"a, b\\"", Done)')).toEqual([
      { field: "status", negate: true, values: ["ready, waiting", 'say "a, b"', "done"] },
    ]);
  });

  it("reads single-quoted values as Jira does, either quote holding the other", () => {
    expect(parseMockJql("status = 'Done'")).toEqual([{ field: "status", negate: false, values: ["done"] }]);
    expect(parseMockJql("status = 'it\\'s' AND priority = High")).toEqual([
      { field: "status", negate: false, values: ["it's"] },
      { field: "priority", negate: false, values: ["high"] },
    ]);
    // An OR, AND, comma or parenthesis inside a single-quoted value is just text.
    expect(parseMockJql("status in ('Ready, waiting', 'a) b', \"c 'd\") AND priority = 'x or y'")).toEqual([
      { field: "status", negate: false, values: ["ready, waiting", "a) b", "c 'd"] },
      { field: "priority", negate: false, values: ["x or y"] },
    ]);
    expect(splitTopLevelAnd("(status = 'a and b') AND priority = 'say \"hi\" and go'")).toEqual([
      "status = 'a and b'",
      "priority = 'say \"hi\" and go'",
    ]);
  });

  it("ignores ORDER BY only outside quoted values", () => {
    expect(parseMockJql('status = "Ready order by rank" ORDER BY created')).toEqual([
      { field: "status", negate: false, values: ["ready order by rank"] },
    ]);
    expect(parseMockJql("status = 'x order by y'")).toEqual([{ field: "status", negate: false, values: ["x order by y"] }]);
    expect(parseMockJql("ORDER BY created")).toEqual([]);
  });

  it("matches issueLinkType by direction", () => {
    const acme = mockSites.acme.issues;
    const blocks = parseMockJql("issueLinkType = blocks");
    const blocked = parseMockJql('issueLinkType = "is blocked by"');
    const web2 = defined(
      acme.find((i) => i.key === "WEB-2"),
      "WEB-2",
    );
    expect(matchesMockJql(web2, blocks)).toBe(false);
    expect(matchesMockJql(web2, blocked)).toBe(true);
  });

  it("doesn't match a ticket without the field to a negated clause, as Jira doesn't", () => {
    const core1 = defined(
      mockSites.acme.issues.find((i) => i.key === "CORE-1"),
      "CORE-1",
    );
    const none = { ...core1, fields: { ...core1.fields, priority: undefined } };
    expect(matchesMockJql(none, parseMockJql("priority != Low"))).toBe(false);
    expect(matchesMockJql(none, parseMockJql("priority not in (Low)"))).toBe(false);
    expect(matchesMockJql(none, parseMockJql("priority in (Low)"))).toBe(false);
  });

  it("tells a ticket without a parent from one with", () => {
    const parentless = defined(
      mockSites.acme.issues.find((i) => !i.fields.parent),
      "a parentless ticket",
    );
    expect(matchesMockJql(parentless, parseMockJql("parent is EMPTY"))).toBe(true);
    expect(matchesMockJql(parentless, parseMockJql("parent is not EMPTY"))).toBe(false);
    expect(matchesMockJql(parentless, parseMockJql("parent not in (CORE-1)"))).toBe(false);
  });

  it("binds AND tighter than OR, as JQL does", () => {
    const core1 = defined(
      mockSites.acme.issues.find((i) => i.key === "CORE-1"),
      "CORE-1",
    );
    // CORE-1 OR (a key it isn't AND a project it isn't in): CORE-1 matches the first branch alone.
    expect(matchesMockJql(core1, parseMockJql("key = CORE-1 OR key = CORE-2 AND project = NOPE"))).toBe(true);
    expect(matchesMockJql(core1, parseMockJql("(key = CORE-1 OR key = CORE-2) AND project = NOPE"))).toBe(false);
    // Inside a group too: its OR isn't flattened into the AND around it.
    expect(matchesMockJql(core1, parseMockJql("project = CORE AND (key = CORE-1 OR key = CORE-2 AND project = NOPE)"))).toBe(true);
  });

  it("rejects what it can't evaluate", () => {
    expect(() => parseMockJql("labels = x")).toThrow();
    expect(() => parseMockJql("assignee is someone")).toThrow();
  });

  it("evaluates OR, IS EMPTY and assignees as Jira does, empty fields matching only IS EMPTY", () => {
    const issue = (key: string, accountId?: string): RawIssue => ({
      id: key,
      key,
      fields: { summary: key, assignee: accountId ? { accountId, displayName: accountId } : null },
    });
    const [ann, bob, none] = [issue("A-1", "ann"), issue("A-2", "bob"), issue("A-3")];
    const keys = (jql: string): string[] => [ann, bob, none].filter((i) => matchesMockJql(i, parseMockJql(jql))).map((i) => i.key);
    expect(keys('assignee not in ("ann")')).toEqual(["A-2"]);
    expect(keys('(assignee not in ("ann") OR assignee is EMPTY)')).toEqual(["A-2", "A-3"]);
    expect(keys("assignee is not EMPTY")).toEqual(["A-1", "A-2"]);
    expect(keys("project = A AND (key = A-1 OR key = A-3)")).toEqual(["A-1", "A-3"]);
    expect(keys("assignee = currentUser()")).toEqual(["A-1", "A-2", "A-3"]); // ignored: the fixtures have no viewer
    expect(keys('key = "currentUser()"')).toEqual([]); // only for assignee: another field's value is just a value
  });
});

describe("default preset on the mock data", () => {
  it("drops Done and unlinked issues but keeps the chain and the cross-site cycle", async () => {
    const selected = mockConfig.sites.filter((s) => mockConfig.defaultSiteIds.includes(s.id));
    const res = await new MultiSiteLoader(new FixtureSource(mockSites, mockLinkTypes)).load(
      { mode: "jql", jql: presetById("open-blockers").jql },
      selected,
      mockConfig.sites,
    );
    if (res.kind !== "ok") throw new Error("expected ok");
    const g = buildGraph({ sites: mockConfig.sites, data: res.data });
    const full = g.nodes.filter((n) => !n.ghost);
    expect(full.every((n) => n.statusCategory !== "done")).toBe(true);
    expect(full.some((n) => n.key === "WEB-3")).toBe(false); // duplicates-only
    expect(full.length).toBeLessThan(20);
    expect(g.cycles).toEqual([["acme:CORE-20", "acme:CORE-21", "partner:PAY-10"]]);
    expect(g.edges.some((e) => e.source === "partner:PAY-3" && e.target === "acme:CORE-10")).toBe(true);
  });
});
