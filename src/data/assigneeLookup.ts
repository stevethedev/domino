import { siteKindOf, type SiteConfig } from "../config/types";
import { UNASSIGNED } from "../graph/visible";
import { pooled } from "../lib/pooled";
import { USER_SEARCH_MAX, type JiraSource } from "./JiraSource";
import type { AssigneeAccounts } from "./narrowQuery";

/** Lookups in flight at once. */
const CONCURRENCY = 4;

/** The most user lookups one call makes. */
export const MAX_LOOKUPS = 100;

/**
 * Each Jira site's account ids for these assignee names: the users the site lists under each name,
 * with those `seen` (on its tickets, or listed as assignable). A name nobody on the site has gets
 * none, so its count there is 0; a name the site can't settle (the lookup failed, was cut short
 * without it, or wasn't made) stays as seen. Names with no ids yet on a site are looked up first,
 * MAX_LOOKUPS in all. Jira lists active users only, so like the ids seen, this takes a name to be
 * the people found.
 */
export async function lookUpAssignees(
  source: JiraSource,
  sites: readonly SiteConfig[],
  siteIds: readonly string[],
  names: readonly string[],
  seen: Readonly<Record<string, AssigneeAccounts>> = {},
): Promise<Record<string, AssigneeAccounts>> {
  const jira = new Set(sites.filter((s) => siteKindOf(s) === "jira").map((s) => s.id));
  const isSeen = ([siteId, name]: readonly [string, string]): boolean => Object.hasOwn(seen[siteId] ?? {}, name);
  const all = [...new Set(siteIds)]
    .filter((id) => jira.has(id))
    .flatMap((siteId) => names.filter((n) => n !== UNASSIGNED && n.trim()).map((name) => [siteId, name] as const));
  const asks = [...all.filter((a) => !isSeen(a)), ...all.filter(isSeen)].slice(0, MAX_LOOKUPS);
  const found = await pooled(
    asks.map(([siteId, name]) => async (): Promise<readonly string[] | null> => {
      try {
        const users = await source.findUsers(siteId, name);
        const ids = users.flatMap((u) => (u.displayName === name && typeof u.accountId === "string" ? [u.accountId] : []));
        return ids.length || users.length < USER_SEARCH_MAX ? ids : null;
      } catch {
        return null;
      }
    }),
    CONCURRENCY,
  );
  const out = Object.fromEntries(Object.entries(seen).map(([siteId, byName]) => [siteId, { ...byName }]));
  asks.forEach(([siteId, name], i) => {
    const ids = found[i];
    if (ids === null) return;
    const bySite = (out[siteId] ??= {});
    const known = Object.hasOwn(bySite, name) ? (bySite[name] ?? []) : [];
    bySite[name] = [...new Set([...known, ...ids])].sort();
  });
  return out;
}

/**
 * The account ids each Jira site's search can leave out for the hidden assignees: those `seen`, and
 * those each hidden name is looked up under. Any id found under a hidden name is a ticket the
 * filters hide, so an id the lookup misses only costs fetching that ticket to drop it.
 */
export async function hiddenAssigneeAccounts(
  source: JiraSource,
  sites: readonly SiteConfig[],
  siteIds: readonly string[],
  hidden: readonly string[],
  seen: Readonly<Record<string, AssigneeAccounts>> = {},
): Promise<Record<string, AssigneeAccounts>> {
  const all = await lookUpAssignees(source, sites, siteIds, hidden, seen);
  return Object.fromEntries(
    Object.entries(all).flatMap(([siteId, byName]) => {
      const withIds = Object.entries(byName).filter(([name, ids]) => ids.length > 0 && hidden.includes(name));
      return withIds.length ? [[siteId, Object.fromEntries(withIds)]] : [];
    }),
  );
}
