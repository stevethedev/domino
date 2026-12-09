import { describe, expect, it } from "vitest";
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

  it("keeps the ids seen where a site can't be asked", async () => {
    const failing = new FixtureSource(mockSites, mockLinkTypes, new Set(["partner"]));
    const seen = { partner: { "Noor Haddad": ["acc-noor-haddad"] } };
    expect(await hiddenAssigneeAccounts(failing, sites, ["partner"], ["Noor Haddad"], seen)).toEqual(seen);
  });
});
