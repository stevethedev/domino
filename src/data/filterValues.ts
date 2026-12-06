import { siteKindOf, type SiteConfig } from "../config/types";
import { statusCategoryOf } from "../graph/buildGraph";
import type { GraphNode, StatusCategory } from "../graph/types";
import type { JiraSource } from "./JiraSource";
import type { RawProjectIssueType, RawSiteData } from "./jiraTypes";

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
}>;

/** The most projects asked about on one site, so a query across a whole site stays a handful of requests. */
export const MAX_PROJECTS_PER_SITE = 20;

/**
 * What to ask each site about: the Jira projects the tickets are in, most tickets first (capped);
 * a GitHub site is asked once, as its values don't depend on the repository.
 */
export function projectsToAsk(nodes: readonly GraphNode[], sites: readonly SiteConfig[]): Map<string, string[]> {
  const bySite = new Map<string, Map<string, number>>();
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

/** The name of a priority as it arrived (unvalidated JSON), or "" for one without. */
const priorityName = (p: unknown): string => (p && typeof p === "object" && "name" in p && typeof p.name === "string" ? p.name.trim() : "");

/** The types, statuses (in the first category a name is seen under), categories and priorities in these answers. */
export function mergeFilterValues(answers: readonly RawProjectIssueType[][], data: readonly RawSiteData[]): ServerFilterValues {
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
  };
}

/**
 * Asks each site for the issue types and statuses of the tickets' projects, and takes the
 * priorities from the search's own data. A site or project that can't answer is left out: its
 * values are still offered where the searched tickets have them.
 */
export async function fetchFilterValues(
  source: JiraSource,
  nodes: readonly GraphNode[],
  data: readonly RawSiteData[],
  sites: readonly SiteConfig[],
): Promise<ServerFilterValues> {
  const asks = [...projectsToAsk(nodes, sites)].flatMap(([siteId, projects]) => projects.map((p) => [siteId, p] as const));
  const answers = await Promise.all(
    asks.map(([siteId, project]) => source.fetchProjectStatuses(siteId, project).catch((): RawProjectIssueType[] => [])),
  );
  return mergeFilterValues(answers, data);
}
