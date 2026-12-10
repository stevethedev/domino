import type { SiteConfig } from "../config/types";
import type { OverCapCount } from "../data/MultiSiteLoader";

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
