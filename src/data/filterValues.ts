import { siteKindOf, type SiteConfig } from "../config/types";
import { statusCategoryOf } from "../graph/buildGraph";
import type { GraphNode, StatusCategory } from "../graph/types";
import type { JiraSource } from "./JiraSource";
import type { RawProjectIssueType, RawSiteData, RawUser } from "./jiraTypes";
import type { SiteSearch } from "./MultiSiteLoader";
import type { AssigneeAccounts } from "./narrowQuery";

/**
 * The values a query's tickets could have, from the sites rather than from the tickets searched:
 * when a search was cut short, the filters can still offer what it didn't reach.
 */
export type ServerFilterValues = Readonly<{
  /** Each status name once, in the first category it's seen under. */
  statuses: readonly Readonly<{ name: string; category: StatusCategory }>[];
  /** Every category the sites put a status in: a name can be in different ones on different sites. */
  categories: readonly StatusCategory[];
  types: readonly string[];
  /** With each one's place in its site's order (most severe first): the lowest across sites. */
  priorities: readonly Readonly<{ name: string; rank: number }>[];
  /** The Jira users who can be assigned tickets in those projects. */
  assignees: readonly string[];
  /** Their account ids on each site, by name. */
  assigneeAccounts: Readonly<Record<string, AssigneeAccounts>>;
}>;

/** The most projects asked about on one site, so a query across a whole site stays a handful of requests. */
export const MAX_PROJECTS_PER_SITE = 20;

const PROJECT_KEY = /^[A-Z][A-Z0-9_]*$/;

/** `jql` with what's inside its quoted values blanked, quotes and length kept, so a clause found in it is found at the same place in `jql`. */
function blankQuoted(jql: string): string {
  let out = "";
  let quote: string | undefined;
  for (let i = 0; i < jql.length; i++) {
    const c = jql.charAt(i);
    if (quote === undefined) {
      if (c === '"' || c === "'") quote = c;
      out += c;
    } else if (c === "\\") {
      out += i + 1 < jql.length ? "  " : " ";
      i++;
    } else if (c === quote) {
      quote = undefined;
      out += c;
    } else out += " ";
  }
  return out;
}

/** A `project = KEY` or `project in (...)` clause, matched where quoted values are blanked. */
const PROJECT_CLAUSE = /\bproject\s*(?:=\s*(?:"[^"]*"|'[^']*'|\w+)|in\s*\([^)]*\))/gi;

/**
 * The project keys a JQL search names in `project = KEY` or `project in (KEY, ...)` (bare, or in either quotes), anywhere in it
 * but inside a quoted value: only ever extra projects to ask about, so a negated or OR'd clause costs a request, nothing more.
 */
export function projectsNamedIn(jql: string): string[] {
  const keys = new Set<string>();
  // Found where quoted values are blanked (so `summary ~ "project = X"` isn't a clause, and a ")" or
  // "," inside a quoted name ends nothing), and read from `jql` at the same places.
  const blanked = blankQuoted(jql);
  for (const found of blanked.matchAll(PROJECT_CLAUSE)) {
    const start = found.index;
    const clause = found[0];
    const open = clause.indexOf("(");
    // One key after "=", or the list between the parentheses, split at the commas outside quotes.
    const [from, to] = open === -1 ? [clause.indexOf("=") + 1, clause.length] : [open + 1, clause.length - 1];
    let at = from;
    for (const piece of clause.slice(from, to).split(",")) {
      const raw = jql.slice(start + at, start + at + piece.length);
      at += piece.length + 1;
      const key = raw
        .trim()
        .replace(/^(["'])(.*)\1$/, "$2")
        .toUpperCase();
      if (PROJECT_KEY.test(key)) keys.add(key);
    }
  }
  return [...keys];
}

/**
 * What to ask each site about: the Jira projects the tickets are in, most tickets first, then the
 * ones the sites' searches name (capped); a GitHub site is asked once, as its values don't depend
 * on the repository.
 */
export function projectsToAsk(
  nodes: readonly GraphNode[],
  sites: readonly SiteConfig[],
  searches: readonly SiteSearch[] = [],
): Map<string, string[]> {
  const bySite = new Map<string, Map<string, number>>();
  for (const { siteId, query } of searches) {
    const site = sites.find((s) => s.id === siteId);
    if (!site || siteKindOf(site) !== "jira") continue;
    const counts = bySite.get(siteId) ?? new Map<string, number>();
    for (const p of projectsNamedIn(query)) counts.set(p, counts.get(p) ?? 0);
    bySite.set(siteId, counts);
  }
  for (const n of nodes) {
    if (n.ghost) continue;
    const site = sites.find((s) => s.id === n.siteId);
    if (!site) continue;
    const project = siteKindOf(site) === "github" ? "" : (n.key.split("-")[0] ?? "");
    const counts = bySite.get(n.siteId) ?? new Map<string, number>();
    bySite.set(n.siteId, counts.set(project, (counts.get(project) ?? 0) + 1));
  }
  return new Map(
    [...bySite].map(([siteId, counts]) => [
      siteId,
      [...counts]
        .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
        .slice(0, MAX_PROJECTS_PER_SITE)
        .map(([p]) => p),
    ]),
  );
}

/** Each site's account ids by display name, from its users. */
function accountsOf(users: readonly Readonly<{ siteId: string; users: readonly RawUser[] }>[]): Record<string, AssigneeAccounts> {
  const out = new Map<string, Map<string, Set<string>>>();
  for (const { siteId, users: list } of users)
    for (const u of list) {
      if (typeof u.displayName !== "string" || !u.displayName || typeof u.accountId !== "string") continue;
      const bySite = out.get(siteId) ?? new Map<string, Set<string>>();
      out.set(siteId, bySite.set(u.displayName, (bySite.get(u.displayName) ?? new Set()).add(u.accountId)));
    }
  return Object.fromEntries(
    [...out].map(([siteId, byName]) => [siteId, Object.fromEntries([...byName].map(([n, ids]) => [n, [...ids].sort()]))]),
  );
}

/** The name of a priority as it arrived (unvalidated JSON), or "" for one without. */
const priorityName = (p: unknown): string => (p && typeof p === "object" && "name" in p && typeof p.name === "string" ? p.name.trim() : "");

/** The types, statuses (in the first category a name is seen under), categories, priorities and assignees in these answers. */
export function mergeFilterValues(
  answers: readonly RawProjectIssueType[][],
  data: readonly RawSiteData[],
  users: readonly Readonly<{ siteId: string; users: readonly RawUser[] }>[] = [],
): ServerFilterValues {
  const types = new Set<string>();
  const statuses = new Map<string, StatusCategory>();
  const categories = new Set<StatusCategory>();
  for (const type of answers.flat()) {
    if (typeof type.name === "string" && type.name) types.add(type.name);
    for (const s of Array.isArray(type.statuses) ? type.statuses : []) {
      if (typeof s.name !== "string" || !s.name) continue;
      const category = statusCategoryOf(s);
      categories.add(category);
      if (!statuses.has(s.name)) statuses.set(s.name, category);
    }
  }
  const ranks = new Map<string, number>();
  for (const d of data)
    (d.priorities ?? []).forEach((p: unknown, rank) => {
      const name = priorityName(p);
      if (name) ranks.set(name, Math.min(rank, ranks.get(name) ?? Infinity));
    });
  return {
    statuses: [...statuses].map(([name, category]) => ({ name, category })),
    categories: [...categories],
    types: [...types],
    priorities: [...ranks].map(([name, rank]) => ({ name, rank })),
    assignees: [
      ...new Set(users.flatMap((u) => u.users).flatMap((u) => (typeof u.displayName === "string" && u.displayName ? [u.displayName] : []))),
    ].sort((a, b) => a.localeCompare(b)),
    assigneeAccounts: accountsOf(users),
  };
}

/**
 * Asks each site for the issue types and statuses of the tickets' projects, and each Jira project
 * for the users who can be assigned its tickets; takes the priorities from the search's own data.
 * A site or project that can't answer is left out: its values are still offered where the
 * searched tickets have them.
 */
export async function fetchFilterValues(
  source: JiraSource,
  nodes: readonly GraphNode[],
  data: readonly RawSiteData[],
  sites: readonly SiteConfig[],
  searches: readonly SiteSearch[] = [],
): Promise<ServerFilterValues> {
  const asks = [...projectsToAsk(nodes, sites, searches)].flatMap(([siteId, projects]) => projects.map((p) => [siteId, p] as const));
  // Both at once: neither needs the other, and the counts wait on all of them.
  const [answers, users] = await Promise.all([
    Promise.all(asks.map(([siteId, project]) => source.fetchProjectStatuses(siteId, project).catch((): RawProjectIssueType[] => []))),
    Promise.all(
      asks.flatMap(([siteId, project]) =>
        project
          ? [
              source
                .fetchAssignableUsers(siteId, project)
                .catch((): RawUser[] => [])
                .then((list) => ({ siteId, users: list })),
            ]
          : [],
      ),
    ),
  ]);
  return mergeFilterValues(answers, data, users);
}
