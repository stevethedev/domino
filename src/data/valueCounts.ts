import pLimit, { type LimitFunction } from "p-limit";
import { siteKindOf, type SiteConfig } from "../config/types";
import type { GraphNode, StatusCategory } from "../graph/types";
import { NO_PRIORITY, UNASSIGNED } from "../graph/visible";
import { combineGitHubQuery } from "./github/query";
import { USER_SEARCH_MAX, type JiraSource } from "./JiraSource";
import { combineJql } from "./jqlPresets";
import type { SiteSearch } from "./MultiSiteLoader";
import type { AssigneeAccounts } from "./narrowQuery";

/** A filter whose values can be counted on the sites. */
export type CountField = "category" | "status" | "type" | "assignee" | "priority";

/** The value each filter puts a ticket under. */
export const FIELD_VALUE: Readonly<Record<CountField, (n: GraphNode) => string>> = {
  category: (n) => n.statusCategory,
  status: (n) => n.statusName,
  type: (n) => n.issueType,
  assignee: (n) => n.assigneeName ?? UNASSIGNED,
  priority: (n) => n.priority?.name ?? NO_PRIORITY,
};

/**
 * A value's count on the whole query: `exact` when every site counted it; else at least `n`, with
 * the tickets searched standing in for the sites that couldn't.
 */
export type ValueCount = Readonly<{ n: number; exact: boolean }>;
export type ValueCounts = Readonly<Record<string, ValueCount>>;

/** The most values counted for one filter, so a menu of hundreds doesn't send hundreds of searches. */
export const MAX_COUNTED_VALUES = 40;
/** Searches in flight at once while counting. */
const CONCURRENCY = 4;

const CATEGORY_ID: Partial<Record<StatusCategory, number>> = { todo: 2, inprogress: 4, done: 3 };
const jqlString = (s: string): string => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** What to add to a site's search for a value: `add` ("" for every ticket), "none" when no ticket can have it, null when the search can't say. */
type Clause = Readonly<{ add: string }> | "none" | null;

/**
 * What to add to a site's search to find the tickets the filters would put under `value`, matching
 * them exactly. `accounts` gives a Jira site's account ids for assignee names.
 */
export function valueClause(field: CountField, value: string, isGitHub: boolean, accounts: AssigneeAccounts = {}): Clause {
  // (`accounts` naming a name with no ids: the site was asked, and has nobody by that name.)
  if (isGitHub) return gitHubClause(field, value);
  switch (field) {
    case "category": {
      const id = CATEGORY_ID[value as StatusCategory];
      return id === undefined ? null : { add: `statusCategory = ${id}` };
    }
    case "status":
      return { add: `status = ${jqlString(value)}` };
    case "type":
      return { add: `issuetype = ${jqlString(value)}` };
    case "priority":
      return { add: value === NO_PRIORITY ? "priority is EMPTY" : `priority = ${jqlString(value)}` };
    case "assignee": {
      if (value === UNASSIGNED) return { add: "assignee is EMPTY" };
      if (!Object.hasOwn(accounts, value)) return null;
      const ids = accounts[value] ?? [];
      return ids.length ? { add: `assignee in (${ids.map(jqlString).join(", ")})` } : "none";
    }
  }
}

/** As Domino reads GitHub (see toRaw.ts): open issues are to do, open pull requests in progress, anything closed done. */
const GITHUB_CATEGORY: Readonly<Record<string, string | undefined>> = {
  todo: "is:issue is:open",
  inprogress: "is:pr is:open",
  done: "is:closed",
};
const GITHUB_STATUS: Readonly<Record<string, string | undefined>> = {
  Open: "is:issue is:open",
  Draft: "is:pr is:open draft:true",
  Merged: "is:pr is:merged",
};

function gitHubClause(field: CountField, value: string): Clause {
  switch (field) {
    case "category": {
      const add = GITHUB_CATEGORY[value];
      return add === undefined ? "none" : { add };
    }
    case "status": {
      const add = GITHUB_STATUS[value];
      return add === undefined ? null : { add };
    }
    case "type":
      // Issues can carry the organization's own issue types, under any name ("Pull request" too,
      // which `is:pr` would leave out), so no type is exact.
      return null;
    case "priority":
      return value === NO_PRIORITY ? { add: "" } : "none";
    case "assignee":
      // The filters look at a ticket's first assignee; `assignee:` would match any of them.
      return null;
  }
}

/**
 * Runs one request of a search's counting (a count, or a user lookup): a limit, so they all share
 * one bound. A request it skips (the search is gone) gives null.
 */
export type CountRunner = <T>(request: () => Promise<T>) => Promise<T | null>;

/** One search's counts, every filter's, share this: at most CONCURRENCY requests at a time. */
export const countLimit = (): LimitFunction => pLimit(CONCURRENCY);

/** A record's own entry for a key anyone can choose (a site id `constructor` isn't Object's). */
const own = <V>(record: Readonly<Record<string, V>>, key: string): V | undefined => (Object.hasOwn(record, key) ? record[key] : undefined);

/** Whether counts on these searches are estimates: Jira's are (approximate-count); GitHub's are exact. */
export function countsAreEstimates(searches: readonly SiteSearch[], sites: readonly SiteConfig[]): boolean {
  const kindOf = new Map(sites.map((s) => [s.id, siteKindOf(s)]));
  return searches.some((s) => kindOf.get(s.siteId) !== "github");
}

/** A lookup's account ids per site and name, with the names it couldn't settle on each site. */
export type AssigneeLookup = Readonly<{
  accounts: Record<string, AssigneeAccounts>;
  /** Per site, names whose lookup failed or was cut short: their ids there may be incomplete. */
  unsettled: Readonly<Record<string, readonly string[]>>;
}>;

/**
 * Each Jira site's account ids for these assignee names: the users the site lists under each name,
 * with those `seen` on its tickets. A name nobody on the site has gets none, so its count there is
 * 0. A name the site can't settle (the lookup failed, or filled a page, so another account with it
 * may be past it) keeps what was found and seen, and is listed as unsettled.
 * Jira lists active users only, so like the ids seen, this takes a name to be the people found.
 */
export async function lookUpAssignees(
  source: JiraSource,
  sites: readonly SiteConfig[],
  siteIds: readonly string[],
  names: readonly string[],
  seen: Readonly<Record<string, AssigneeAccounts>> = {},
  run: CountRunner = countLimit(),
): Promise<AssigneeLookup> {
  const jira = new Set(sites.filter((s) => siteKindOf(s) === "jira").map((s) => s.id));
  const asks = [...new Set(siteIds)]
    .filter((id) => jira.has(id))
    .flatMap((siteId) => names.filter((n) => n !== UNASSIGNED && n.trim()).map((name) => [siteId, name] as const));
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
  asks.forEach(([siteId, name], i) => {
    // A lookup the runner skipped (the search is gone) settles nothing.
    const { ids, settled } = found[i] ?? { ids: [], settled: false };
    if (!settled) unsettled.set(siteId, [...(unsettled.get(siteId) ?? []), name]);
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

/** The fields counted by name, which the sites match in any case. */
const byName: ReadonlySet<CountField> = new Set(["status", "type", "priority"]);

/** The values another value spells the same but for case. */
function namesClashingInCase(values: readonly string[]): Set<string> {
  const spellings = new Map<string, Set<string>>();
  for (const v of values) spellings.set(v.toLowerCase(), (spellings.get(v.toLowerCase()) ?? new Set<string>()).add(v));
  return new Set([...spellings.values()].flatMap((same) => (same.size > 1 ? [...same] : [])));
}

/**
 * How many tickets of the whole query each value covers, summed over the sites' searches (the
 * first MAX_COUNTED_VALUES values). Where a site can't count a value, or fails to, its `searched`
 * tickets stand in (a lower bound, as they're part of its query) and the count isn't exact.
 */
export async function countValues(
  source: JiraSource,
  searches: readonly SiteSearch[],
  sites: readonly SiteConfig[],
  field: CountField,
  values: readonly string[],
  accounts: Readonly<Record<string, AssigneeAccounts>> = {},
  searched: readonly GraphNode[] = [],
  run: CountRunner = countLimit(),
): Promise<ValueCounts> {
  const counted = values.slice(0, MAX_COUNTED_VALUES);
  const { accounts: ids, unsettled } =
    field === "assignee"
      ? await lookUpAssignees(
          source,
          sites,
          searches.map((s) => s.siteId),
          counted,
          accounts,
          run,
        )
      : { accounts, unsettled: {} };
  const kindOf = new Map(sites.map((s) => [s.id, siteKindOf(s)]));
  const clashing = byName.has(field) ? namesClashingInCase(values) : new Set<string>();
  const tasks = counted.flatMap((value) =>
    searches.map(({ siteId, query }) => async (): Promise<number | null> => {
      const isGitHub = kindOf.get(siteId) === "github";
      const clause = valueClause(field, value, isGitHub, own(ids, siteId));
      if (clause === "none") return 0;
      // A clash: the sites would count both spellings for each, where the filters show each its own.
      if (clause === null || clashing.has(value)) return null;
      try {
        return await source.countByJql(siteId, isGitHub ? combineGitHubQuery(query, clause.add) : combineJql(query, clause.add));
      } catch {
        return null;
      }
    }),
  );
  const results = await Promise.all(tasks.map((task) => run(task)));
  const siteIds = [...new Set(searches.map((s) => s.siteId))];
  return Object.fromEntries(
    counted.map((value, v): [string, ValueCount] => {
      const perSearch = results.slice(v * searches.length, (v + 1) * searches.length);
      return [
        value,
        siteIds
          .map((siteId): ValueCount => {
            const ns = perSearch.filter((_, i) => searches[i]?.siteId === siteId);
            const sum = ns.reduce<number>((a, n) => a + (n ?? 0), 0);
            // A name the site's lookup couldn't settle may have accounts it didn't find: at least `sum`.
            const settled = !own(unsettled, siteId)?.includes(value);
            if (settled && ns.every((n) => n !== null)) return { n: sum, exact: true };
            const seen = searched.filter((x) => x.siteId === siteId && FIELD_VALUE[field](x) === value).length;
            return { n: Math.max(sum, seen), exact: false };
          })
          .reduce((a, b) => ({ n: a.n + b.n, exact: a.exact && b.exact }), { n: 0, exact: true }),
      ];
    }),
  );
}
