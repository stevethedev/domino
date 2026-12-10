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
  if (over.uncounted) return `Too many tickets: at least ${n} match.`;
  return over.more ? `Too many tickets: more than ${n} match.` : `Too many tickets: ${n} match.`;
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

export function narrowingOf(
  over: OverCapCount,
  overview: readonly GraphNode[] | undefined,
  filters: IssueFilters,
  maxTickets: number,
): Narrowing {
  if (!overview) return { kind: "none" };
  if (over.short) return { kind: "incomplete" };
  if (over.counted === "nodes") return { kind: "links" };
  if (over.more) return { kind: "incomplete" };
  if (!hasIssueFilters(filters)) return { kind: "none" };
  const count = overview.filter((n) => passesIssueFilters(n, filters)).length;
  return { kind: count <= maxTickets ? "fits" : "over", count };
}
