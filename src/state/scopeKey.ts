import { limitsOf, siteKindOf, type DominoConfig, type SiteConfig } from "../config/types";
import type { Scope } from "../data/MultiSiteLoader";
import { hasIssueFilters, type IssueFilters } from "../graph/visible";

/** The filters' lists in a fixed order, each sorted, so the same filters always serialize the same way. */
const canonicalFilters = (f: IssueFilters): IssueFilters => ({
  hiddenCategories: [...f.hiddenCategories].sort(),
  hiddenStatuses: [...f.hiddenStatuses].sort(),
  hiddenTypes: [...f.hiddenTypes].sort(),
  hiddenAssignees: [...f.hiddenAssignees].sort(),
  hiddenPriorities: [...f.hiddenPriorities].sort(),
});

/**
 * The scope's fields in a fixed order, so equal scopes always serialize the same way. The GitHub
 * search counts only when a GitHub site is selected (only those run it), so Jira-only scopes keep
 * the keys they had before GitHub support.
 */
function canonicalScope(scope: Scope, sites: readonly SiteConfig[]): Scope {
  switch (scope.mode) {
    case "jql": {
      const github = sites.some((s) => siteKindOf(s) === "github") ? scope.github?.trim() : undefined;
      const query: Scope = github ? { mode: "jql", jql: scope.jql, github } : { mode: "jql", jql: scope.jql };
      // Only when it narrows anything, so a query loaded without filters keeps the key it always had.
      return scope.narrow && hasIssueFilters(scope.narrow) ? { ...query, narrow: canonicalFilters(scope.narrow) } : query;
    }
    case "epic":
      return { mode: "epic", siteId: scope.siteId, key: scope.key };
    case "seed":
      return { mode: "seed", siteId: scope.siteId, key: scope.key, depth: scope.depth };
  }
}

/**
 * Stable identity of a scope: the selected sites plus the query or mode. Stored per scope by
 * "Since you last looked" and the ticket cache, so the format must not change.
 */
export const scopeKeyOf = (sites: readonly SiteConfig[], scope: Scope): string =>
  JSON.stringify({ sites: sites.map((s) => s.id).sort(), scope: canonicalScope(scope, sites) });

/**
 * Everything a load's result depends on: the scope, where the data comes from, and each selected
 * site's address, account and filter. Every configured site's address and filter count too: links
 * are matched to sites by URL, and on an address several sites share, by whose filter covers the
 * ticket (src/data/siteScope.ts). So do the limits: a scope too big for one may fit another.
 * Labels, colours and default selections don't count: changing them redraws the graph without
 * loading it again.
 */
export function loadKeyOf(config: DominoConfig, selected: readonly SiteConfig[], scope: Scope): string {
  return JSON.stringify({
    scope: scopeKeyOf(selected, scope),
    backend: config.backend,
    limits: limitsOf(config),
    selected: selected.map((s) => [s.id, s.baseUrl, s.auth, s.baseJql ?? "", s.cloudId ?? ""]),
    all: config.sites.map((s) => [s.id, s.baseUrl, s.baseJql ?? ""]),
  });
}
