import { describe, expect, it } from "vitest";
import type { GraphNode } from "../../graph/types";
import { UNASSIGNED } from "../../graph/visible";
import { hiddenAssigneeAccounts } from "../assigneeLookup";
import { FixtureSource } from "../FixtureSource";
import { mockConfig, mockLinkTypes, mockSites } from "../mockData";
import { narrowJql } from "../narrowQuery";

const sites = mockConfig.sites;
const filters = (hiddenAssignees: string[]): Parameters<typeof narrowJql>[0] => ({
  hiddenCategories: [],
  hiddenStatuses: [],
  hiddenTypes: [],
  hiddenAssignees,
  hiddenPriorities: [],
});

describe("hiddenAssigneeAccounts", () => {
  it("finds a hidden name's ids on each Jira site, beyond the ones seen, and only for hidden names", async () => {
    const source = new FixtureSource(mockSites, mockLinkTypes);
    const seen = { acme: { "Priya Raman": ["acc-priya-raman"] } };
    const accounts = await hiddenAssigneeAccounts(
      source,
      sites,
      ["acme", "partner", "gh"],
      ["Priya Raman", "Noor Haddad", UNASSIGNED],
      seen,
    );
    // Noor is only on Partner; nobody on Acme or Partner by the other's name, so those are left out.
    expect(accounts).toEqual({ acme: { "Priya Raman": ["acc-priya-raman"] }, partner: { "Noor Haddad": ["acc-noor-haddad"] } });
  });

  it("lets each site's search leave the looked-up tickets out, and only those the filters hide", async () => {
    const source = new FixtureSource(mockSites, mockLinkTypes);
    const hidden = ["Noor Haddad"];
    const accounts = await hiddenAssigneeAccounts(source, sites, ["partner"], hidden);
    const jql = narrowJql(filters(hidden), { statuses: new Set(), priorities: new Set() }, accounts.partner);
    const all = await source.fetchByJql("partner", "project in (PAY, CORE)");
    const narrowed = await source.fetchByJql("partner", `(project in (PAY, CORE)) AND ${jql}`);
    expect(narrowed.issues.map((i) => i.key).sort()).toEqual(
      all.issues
        .filter((i) => i.fields.assignee?.displayName !== "Noor Haddad")
        .map((i) => i.key)
        .sort(),
    );
  });

  it("drops the ids saved from an earlier load for a name the site settles, as its account was renamed", async () => {
    const source = new FixtureSource(mockSites, mockLinkTypes);
    // Ada was renamed: no account on Acme has her name now, so her saved id is someone else's.
    const saved = { acme: { Ada: ["acc-renamed"], "Priya Raman": ["acc-old-priya"] } };
    const seen = { acme: { "Priya Raman": ["acc-inactive-priya"] } };
    const accounts = await hiddenAssigneeAccounts(source, sites, ["acme"], ["Ada", "Priya Raman"], seen, saved);
    // The ids on this load's tickets stay: Jira lists only active users, so the lookup may not find them.
    expect(accounts).toEqual({ acme: { "Priya Raman": ["acc-inactive-priya", "acc-priya-raman"] } });
  });

  it("keeps the saved ids for a name the site can't settle", async () => {
    const failing = new FixtureSource(mockSites, mockLinkTypes, new Set(["partner"]));
    const saved = { partner: { Ada: ["acc-ada"] } };
    expect(await hiddenAssigneeAccounts(failing, sites, ["partner"], ["Ada"], {}, saved)).toEqual(saved);
  });

  it("doesn't keep a saved id the site can't settle when the tickets show its account under another name", async () => {
    const failing = new FixtureSource(mockSites, mockLinkTypes, new Set(["partner"]));
    const saved = { partner: { Ada: ["acc-ada", "acc-ada-2"] } };
    // Ada's first account is Bo's now: leaving its tickets out would leave out tickets the filters show.
    const tickets = [{ siteId: "partner", assigneeName: "Bo", assigneeAccountId: "acc-ada", ghost: false } as GraphNode];
    expect(await hiddenAssigneeAccounts(failing, sites, ["partner"], ["Ada"], {}, saved, tickets)).toEqual({
      partner: { Ada: ["acc-ada-2"] },
    });
  });

  it("keeps the ids seen where a site can't be asked", async () => {
    const failing = new FixtureSource(mockSites, mockLinkTypes, new Set(["partner"]));
    const seen = { partner: { "Noor Haddad": ["acc-noor-haddad"] } };
    expect(await hiddenAssigneeAccounts(failing, sites, ["partner"], ["Noor Haddad"], seen)).toEqual(seen);
  });
});
