import pLimit from "p-limit";
import { siteKindOf, type SiteConfig } from "../config/types";
import type { GraphNode } from "../graph/types";
import { UNASSIGNED } from "../graph/visible";
import { USER_SEARCH_MAX, type JiraSource } from "./JiraSource";
import { assigneeAccountsOf, type AssigneeAccounts } from "./narrowQuery";
import type { CountRunner } from "./valueCounts";

/** Lookups in flight at once. */
const CONCURRENCY = 4;

/** The most user lookups one call makes. */
export const MAX_LOOKUPS = 100;

/** A lookup's account ids per site and name, with the names it couldn't settle on each site. */
export type AssigneeLookup = Readonly<{
  accounts: Record<string, AssigneeAccounts>;
  /** Per site, names whose lookup failed, was cut short or wasn't made: their ids there may be incomplete. */
  unsettled: Readonly<Record<string, readonly string[]>>;
}>;

/**
 * Each Jira site's account ids for these assignee names: the users the site lists under each name,
 * with those `seen` (on its tickets, or listed as assignable). A name nobody on the site has gets
 * none, so its count there is 0. A name the site can't settle (the lookup failed, filled a page so
 * another account with it may be past it, or wasn't made) keeps what was found and seen, and is
 * listed as unsettled. Names with no ids yet on a site are looked up first, MAX_LOOKUPS in all.
 * Jira lists active users only, so like the ids seen, this takes a name to be the people found.
 */
export async function lookUpAssignees(
  source: JiraSource,
  sites: readonly SiteConfig[],
  siteIds: readonly string[],
  names: readonly string[],
  seen: Readonly<Record<string, AssigneeAccounts>> = {},
  run: CountRunner = pLimit(CONCURRENCY),
): Promise<AssigneeLookup> {
  const jira = new Set(sites.filter((s) => siteKindOf(s) === "jira").map((s) => s.id));
  const isSeen = ([siteId, name]: readonly [string, string]): boolean =>
    Object.hasOwn(seen, siteId) && Object.hasOwn(seen[siteId] ?? {}, name);
  const all = [...new Set(siteIds)]
    .filter((id) => jira.has(id))
    .flatMap((siteId) => names.filter((n) => n !== UNASSIGNED && n.trim()).map((name) => [siteId, name] as const));
  const asks = [...all.filter((a) => !isSeen(a)), ...all.filter(isSeen)].slice(0, MAX_LOOKUPS);
  const found = await Promise.all(
    asks.map(([siteId, name]) =>
      run(async (): Promise<Readonly<{ ids: readonly string[]; settled: boolean }>> => {
        try {
          const users = await source.findUsers(siteId, name);
          const ids = users.flatMap((u) => (u.displayName === name && typeof u.accountId === "string" ? [u.accountId] : []));
          return { ids, settled: users.length < USER_SEARCH_MAX };
        } catch {
          return { ids: [], settled: false };
        }
      }),
    ),
  );
  // Maps, as site ids and names are anyone's to choose (`constructor`, `__proto__`).
  const accounts = new Map(Object.entries(seen).map(([siteId, byName]) => [siteId, new Map(Object.entries(byName))]));
  const unsettled = new Map<string, string[]>();
  const unsettle = (siteId: string, name: string): void => {
    unsettled.set(siteId, [...(unsettled.get(siteId) ?? []), name]);
  };
  for (const [siteId, name] of all.filter((a) => !asks.includes(a))) unsettle(siteId, name);
  asks.forEach(([siteId, name], i) => {
    // A lookup the runner skipped (the search is gone) settles nothing.
    const { ids, settled } = found[i] ?? { ids: [], settled: false };
    if (!settled) unsettle(siteId, name);
    // Nothing found and nothing settled: leave the name as seen (or absent, so it can't be counted).
    if (!settled && ids.length === 0) return;
    const bySite = accounts.get(siteId) ?? new Map<string, readonly string[]>();
    accounts.set(siteId, bySite.set(name, [...new Set([...(bySite.get(name) ?? []), ...ids])].sort()));
  });
  return {
    accounts: Object.fromEntries([...accounts].map(([siteId, byName]) => [siteId, Object.fromEntries(byName)])),
    unsettled: Object.fromEntries(unsettled),
  };
}

/**
 * The account ids each Jira site's search can leave out for the hidden assignees: those `seen` on
 * this load's tickets, and those each hidden name is looked up under. Any id found under a hidden
 * name is a ticket the filters hide, so an id the lookup misses only costs fetching that ticket to
 * drop it. Ids `saved` from an earlier load are kept only where a site's lookup couldn't settle the
 * name: where it did, they may be a renamed account's, whose tickets the filters no longer hide. Nor
 * is one kept that this load's `tickets` show under another name, for the same reason.
 */
export async function hiddenAssigneeAccounts(
  source: JiraSource,
  sites: readonly SiteConfig[],
  siteIds: readonly string[],
  hidden: readonly string[],
  seen: Readonly<Record<string, AssigneeAccounts>> = {},
  saved: Readonly<Record<string, AssigneeAccounts>> = {},
  tickets: readonly GraphNode[] = [],
): Promise<Record<string, AssigneeAccounts>> {
  const { accounts: found, unsettled } = await lookUpAssignees(source, sites, siteIds, hidden, seen);
  const savedStill = assigneeAccountsOf(tickets, hidden, sites, saved);
  const asked = new Set(siteIds);
  const settles = (siteId: string, name: string): boolean =>
    asked.has(siteId) && !(Object.hasOwn(unsettled, siteId) && unsettled[siteId]?.includes(name));
  const bySite = new Map(Object.entries(found).map(([siteId, byName]) => [siteId, new Map(Object.entries(byName))]));
  for (const [siteId, byName] of Object.entries(savedStill))
    for (const [name, ids] of Object.entries(byName)) {
      if (settles(siteId, name)) continue;
      const names = bySite.get(siteId) ?? new Map<string, readonly string[]>();
      bySite.set(siteId, names.set(name, [...new Set([...(names.get(name) ?? []), ...ids])].sort()));
    }
  return Object.fromEntries(
    [...bySite].flatMap(([siteId, byName]) => {
      const withIds = [...byName].filter(([name, ids]) => ids.length > 0 && hidden.includes(name));
      return withIds.length ? [[siteId, Object.fromEntries(withIds)]] : [];
    }),
  );
}
