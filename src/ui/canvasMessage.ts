import type { SiteConfig } from "../config/types";
import type { OverCapCount } from "../data/MultiSiteLoader";
import type { GraphNode } from "../graph/types";
import { hasIssueFilters, passesIssueFilters, type IssueFilters } from "../graph/visible";

/** Why no site is loading: there are none, they're all turned off, or none is selected in Sites. */
export function noSitesShown(sites: readonly SiteConfig[]): "none" | "all off" | "none selected" {
  if (sites.length === 0) return "none";
  return sites.some((s) => s.enabled) ? "none selected" : "all off";
}

/** The headline for a scope over the cap: how many tickets it has, as far as Domino counted. */
export function overCapHeadline(over: OverCapCount): string {
  const n = over.count.toLocaleString();
  if (over.counted === "nodes") return `Too many tickets: ${n}+ with the tickets they link to.`;
  // A failed site's estimate is missing too, so only the lower bound holds.
  if (over.uncounted) return `Too many tickets: at least ${n} match.`;
  if (!over.more) return `Too many tickets: ${n} match.`;
  return over.about !== undefined && over.about > over.count
    ? `Too many tickets: about ${over.about.toLocaleString()} match.`
    : `Too many tickets: more than ${n} match.`;
}

/**
 * What the Display filters would make of a query over the cap, from the tickets its search found:
 * `fits` and `over` count what they show; `incomplete` when a site had more than was searched, so
 * filtering what was found can't say what loading would bring; `links` when the tickets fit but
 * the ones they link to took the scope over (only loading again can tell how far the filters help).
 */
export type Narrowing =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "fits" | "over"; count: number }>
  | Readonly<{ kind: "incomplete" }>
  | Readonly<{ kind: "links" }>;

/**
 * A search over the cap that counted only its first tickets: short of its exact total (whatever went
 * over), or past the overview limit (`more` on a `nodes` count means the links, not the search).
 */
export const isCutShort = (over: OverCapCount): boolean => over.short === true || (over.counted === "matches" && over.more);

const HIDDEN_LISTS = [
  "hiddenCategories",
  "hiddenStatuses",
  "hiddenTypes",
  "hiddenAssignees",
  "hiddenPriorities",
] as const satisfies readonly (keyof IssueFilters)[];

/** Whether `filters` show a ticket `searched` hid: one the search they narrowed left out. */
const showsMoreThan = (filters: IssueFilters, searched: IssueFilters): boolean =>
  HIDDEN_LISTS.some((list) => {
    const hiddenNow: readonly string[] = filters[list];
    const hiddenThen: readonly string[] = searched[list];
    return hiddenThen.some((v) => !hiddenNow.includes(v));
  });

export function narrowingOf(
  over: OverCapCount,
  overview: readonly GraphNode[] | undefined,
  filters: IssueFilters,
  maxTickets: number,
): Narrowing {
  if (!overview) return { kind: "none" };
  // A search cut short can't be completed by hiding more and loading again, so it isn't `links`.
  if (over.counted === "nodes" && !over.short) return { kind: "links" };
  if (!hasIssueFilters(filters)) return { kind: "none" };
  if (isCutShort(over) || (over.searchedWith && showsMoreThan(filters, over.searchedWith))) return { kind: "incomplete" };
  const count = overview.filter((n) => passesIssueFilters(n, filters)).length;
  return { kind: count <= maxTickets ? "fits" : "over", count };
}
