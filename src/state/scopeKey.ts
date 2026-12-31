import { limitsOf, siteKindOf, type DominoConfig, type SiteConfig } from "../config/types";
import type { Scope } from "../data/MultiSiteLoader";
import { hasIssueFilters, type IssueFilters } from "../graph/visible";

/** Lists added after scope keys were first stored: written only when they hide something, so older keys stay the same. */
const LATER_LISTS = ["hiddenReporters", "hiddenReleases", "hiddenProjects"] as const satisfies readonly (keyof IssueFilters)[];

/** The filters' lists in a fixed order, each sorted, so the same filters always serialize the same way. */
const canonicalFilters = (f: IssueFilters): Partial<IssueFilters> => ({
  hiddenCategories: [...f.hiddenCategories].sort(),
  hiddenStatuses: [...f.hiddenStatuses].sort(),
  hiddenTypes: [...f.hiddenTypes].sort(),
  hiddenAssignees: [...f.hiddenAssignees].sort(),
  hiddenPriorities: [...f.hiddenPriorities].sort(),
  ...Object.fromEntries(LATER_LISTS.flatMap((list) => (f[list].length > 0 ? [[list, [...f[list]].sort()]] : []))),
});

/**
 * The scope's fields in a fixed order, so equal scopes always serialize the same way. The GitHub
 * search counts only when a GitHub site is selected (only those run it), so Jira-only scopes keep
 * the keys they had before GitHub support. Only ever serialized, and its filters leave out the later
 * lists that hide nothing, so it isn't quite a `Scope`.
 */
function canonicalScope(scope: Scope, sites: readonly SiteConfig[]): Readonly<Record<string, unknown>> {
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
