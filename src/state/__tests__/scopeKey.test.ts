import { describe, expect, it } from "vitest";
import type { DominoConfig, SiteConfig } from "../../config/types";
import type { Scope } from "../../data/MultiSiteLoader";
import { NO_ISSUE_FILTERS } from "../../graph/visible";
import { loadKeyOf, scopeKeyOf } from "../scopeKey";

const site = (id: string, extra: Partial<SiteConfig> = {}): SiteConfig => ({
  id,
  label: id.toUpperCase(),
  baseUrl: `https://${id}.atlassian.net`,
  auth: { type: "apiToken", email: "bot@example.com", secretRef: "DOMINO_TOKEN" },
  color: "#123456",
  enabled: true,
  ...extra,
});

describe("scopeKeyOf", () => {
  it("keeps the format that stored scope keys (Since you last looked) use", () => {
    expect(scopeKeyOf([site("b"), site("a")], { mode: "jql", jql: "project = X" })).toBe(
      '{"sites":["a","b"],"scope":{"mode":"jql","jql":"project = X"}}',
    );
    expect(scopeKeyOf([site("a")], { mode: "seed", siteId: "a", key: "A-1", depth: 2 })).toBe(
      '{"sites":["a"],"scope":{"mode":"seed","siteId":"a","key":"A-1","depth":2}}',
    );
  });

  it("counts the GitHub search only when a GitHub site is selected", () => {
    const gh = site("gh", { kind: "github", baseUrl: "https://github.com", auth: { type: "githubToken", secretRef: "T" } });
    const scope: Scope = { mode: "jql", jql: "project = X", github: " is:open " };
    expect(scopeKeyOf([site("a")], scope)).toBe(scopeKeyOf([site("a")], { mode: "jql", jql: "project = X" }));
    expect(scopeKeyOf([site("a"), gh], scope)).toBe('{"sites":["a","gh"],"scope":{"mode":"jql","jql":"project = X","github":"is:open"}}');
    expect(scopeKeyOf([gh], { ...scope, github: "" })).toBe('{"sites":["gh"],"scope":{"mode":"jql","jql":"project = X"}}');
  });

  it("counts a query's narrowing filters only when they hide something, in any order", () => {
    const query: Scope = { mode: "jql", jql: "project = X" };
    expect(scopeKeyOf([site("a")], { ...query, narrow: NO_ISSUE_FILTERS })).toBe(scopeKeyOf([site("a")], query));
    const narrow = (hiddenStatuses: string[]): Scope => ({ ...query, narrow: { ...NO_ISSUE_FILTERS, hiddenStatuses } });
    expect(scopeKeyOf([site("a")], narrow(["Done", "Backlog"]))).toBe(scopeKeyOf([site("a")], narrow(["Backlog", "Done"])));
    expect(scopeKeyOf([site("a")], narrow(["Done"]))).not.toBe(scopeKeyOf([site("a")], query));
  });

  it("writes the reporter, release and project lists only when they hide something, so older keys stay the same", () => {
    const query: Scope = { mode: "jql", jql: "project = X", narrow: { ...NO_ISSUE_FILTERS, hiddenStatuses: ["Done"] } };
    expect(scopeKeyOf([site("a")], query)).toBe(
      '{"sites":["a"],"scope":{"mode":"jql","jql":"project = X","narrow":{"hiddenCategories":[],"hiddenStatuses":["Done"],"hiddenTypes":[],"hiddenAssignees":[],"hiddenPriorities":[]}}}',
    );
    const byRelease: Scope = { ...query, narrow: { ...NO_ISSUE_FILTERS, hiddenReleases: ["2.0", "1.0"] } };
    expect(scopeKeyOf([site("a")], byRelease)).toContain('"hiddenReleases":["1.0","2.0"]');
    expect(scopeKeyOf([site("a")], byRelease)).not.toContain("hiddenReporters");
  });

  it("is the same however the scope object was built", () => {
    const reordered = JSON.parse('{"key":"A-1","siteId":"a","mode":"epic"}') as Scope;
    expect(scopeKeyOf([site("a")], reordered)).toBe(scopeKeyOf([site("a")], { mode: "epic", siteId: "a", key: "A-1" }));
  });
});

describe("loadKeyOf", () => {
  const scope: Scope = { mode: "jql", jql: "project = X" };
  const config: DominoConfig = { sites: [site("a"), site("b")], defaultSiteIds: ["a"], backend: "jira" };
  const key = loadKeyOf(config, [site("a")], scope);

  it("ignores labels, colours and default selections", () => {
    const cosmetic: DominoConfig = { ...config, sites: [site("a", { label: "Renamed", color: "#000" }), site("b")], defaultSiteIds: [] };
    expect(loadKeyOf(cosmetic, [site("a", { label: "Renamed", color: "#000" })], scope)).toBe(key);
  });

  it("changes with the scope, backend, a selected site's address, account, filter or cloud id, or any site's address", () => {
    const changed = [
      loadKeyOf(config, [site("a")], { mode: "jql", jql: "project = Y" }),
      loadKeyOf({ ...config, backend: "mock" }, [site("a")], scope),
      loadKeyOf(config, [site("a", { baseUrl: "https://other.atlassian.net" })], scope),
      loadKeyOf(config, [site("a", { auth: { type: "oauth3lo" } })], scope),
      loadKeyOf(config, [site("a", { baseJql: "project = Z" })], scope),
      loadKeyOf(config, [site("a", { cloudId: "c-1" })], scope),
      loadKeyOf({ ...config, sites: [site("a"), site("b", { baseUrl: "https://moved.atlassian.net" })] }, [site("a")], scope),
    ];
    for (const k of changed) expect(k).not.toBe(key);
  });

  it("changes with an unselected site's filter, which decides where links to its tickets load", () => {
    const refiltered: DominoConfig = { ...config, sites: [site("a"), site("b", { baseJql: "project = B" })] };
    expect(loadKeyOf(refiltered, [site("a")], scope)).not.toBe(key);
  });
});
