import pLimit, { type LimitFunction } from "p-limit";
import { siteKindOf, type SiteConfig } from "../config/types";
import type { GraphNode, StatusCategory } from "../graph/types";
import { NO_PRIORITY, UNASSIGNED } from "../graph/visible";
import { combineGitHubQuery } from "./github/query";
import { DOMINO_GITHUB_STATUS_NAMES } from "./github/toRaw";
import { lookUpAssignees } from "./assigneeLookup";
import type { JiraSource } from "./JiraSource";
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

/** The values of one filter counted one by one; the rest are counted in groups (see countInGroups). */
export const MAX_COUNTED_VALUES = 40;
/** Searches in flight at once while counting. */
const CONCURRENCY = 4;

const CATEGORY_ID: Partial<Record<StatusCategory, number>> = { todo: 2, inprogress: 4, done: 3 };
const jqlString = (s: string): string => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** What to add to a site's search for a value: `add` ("" for every ticket), "none" when no ticket can have it, null when the search can't say. */
type Clause = Readonly<{ add: string }> | "none" | null;

/**
 * How a site searches: JQL, GitHub search, or GitHub search that knows native issue statuses
 * (`status:`, `no:status`), which github.com has and Enterprise Server may not.
 */
export type SearchDialect = "jql" | "github" | "githubStatuses";

export function searchDialectOf(site: Pick<SiteConfig, "kind" | "baseUrl">): SearchDialect {
  if (siteKindOf(site) !== "github") return "jql";
  try {
    return new URL(site.baseUrl).hostname === "github.com" ? "githubStatuses" : "github";
  } catch {
    return "github";
  }
}

/**
 * What to add to a site's search to find the tickets the filters would put under `value`, matching
 * them exactly. `accounts` gives a Jira site's account ids for assignee names.
 */
export function valueClause(field: CountField, value: string, dialect: SearchDialect, accounts: AssigneeAccounts = {}): Clause {
  // (`accounts` naming a name with no ids: the site was asked, and has nobody by that name.)
  if (dialect !== "jql") return gitHubClause(field, value, dialect === "githubStatuses");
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

/**
 * As Domino reads GitHub (see toRaw.ts): anything closed is done. An open issue's native status puts
 * it in to do or in progress by the status's category, and search only takes status names, which
 * each repository chooses, so those two aren't counted exactly.
 */
const GITHUB_CATEGORY: Readonly<Record<string, Clause>> = {
  todo: null,
  inprogress: null,
  done: { add: "is:closed" },
};

/**
 * Domino's own statuses that search can find: issues with a native status of that name, plus the
 * tickets Domino gives it (pull requests, issues without a status). The rest (Open, Closed, In review,
 * Approved, Needs changes) depend on what search can't say: whether an issue's status has that name,
 * or a pull request's reviews.
 */
const DOMINO_STATUS: Readonly<Record<string, (native: string) => string>> = {
  Draft: (native) => `(is:pr is:open draft:true) OR (${native})`,
  "Not planned": (native) => `(${native}) OR (is:issue is:closed no:status reason:"not planned")`,
  Duplicate: (native) => `(${native}) OR (is:issue is:closed no:status reason:duplicate)`,
};
const dominoStatusNames = new Set(DOMINO_GITHUB_STATUS_NAMES.map((n) => n.toLowerCase()));

/**
 * A status's tickets on GitHub. "Merged" is pull requests' alone. With native statuses, any other name
 * is an issue's (`status:` matches names in any case, and fails the count on one no repository has).
 */
function gitHubStatusClause(value: string, withStatuses: boolean): Clause {
  if (value === "Merged") return { add: "is:pr is:merged" };
  if (!withStatuses || !value.trim() || /["\\]/.test(value)) return null;
  const native = `is:issue status:"${value}"`;
  if (Object.hasOwn(DOMINO_STATUS, value)) return { add: DOMINO_STATUS[value](native) };
  // Domino's own name, or one spelled like it: Domino's tickets would count under it too.
  return dominoStatusNames.has(value.toLowerCase()) ? null : { add: native };
}

function gitHubClause(field: CountField, value: string, withStatuses: boolean): Clause {
  switch (field) {
    case "category":
      return Object.hasOwn(GITHUB_CATEGORY, value) ? GITHUB_CATEGORY[value] : "none";
    case "status":
      return gitHubStatusClause(value, withStatuses);
    case "type":
      // Issues can carry the organization's own issue types, under any name ("Pull request" too,
      // which `is:pr` would leave out), so no type is exact.
      return null;
    case "priority":
      // An issue's priority is an organization's issue field, which Domino finds by name
      // (toRaw.ts); search can't match that rule, so no priority is exact.
      return null;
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

/** Searches each site's search may spend counting the values past the first MAX_COUNTED_VALUES. */
export const MAX_GROUP_SEARCHES = 40;
/** The most values one of those searches counts together. */
export const MAX_GROUP = 50;

type Candidate = Readonly<{ value: string; add: string }>;

/** The fields counted by name, which the sites match in any case. */
const byName: ReadonlySet<CountField> = new Set(["status", "type", "priority"]);

/** The values another value spells the same but for case. */
function namesClashingInCase(values: readonly string[]): Set<string> {
  const spellings = new Map<string, Set<string>>();
  for (const v of values) spellings.set(v.toLowerCase(), (spellings.get(v.toLowerCase()) ?? new Set<string>()).add(v));
  return new Set([...spellings.values()].flatMap((same) => (same.size > 1 ? [...same] : [])));
}

/**
 * Each candidate's count on one search, a group at a time: a group counting none puts every value
 * in it at 0; one counting some, or failing (Jira rejects a search naming a status it doesn't have,
 * so one such value fails the rest with it), is split in half and counted again, down to single
 * values, within MAX_GROUP_SEARCHES (values left over are null). Jira counts a group with OR; GitHub
 * search can't OR qualifiers, so there each value is its own group.
 */
export async function countInGroups(
  count: (add: string) => Promise<number | null>,
  candidates: readonly Candidate[],
  isGitHub: boolean,
  run: CountRunner = countLimit(),
): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  const size = isGitHub ? 1 : MAX_GROUP;
  let queue: (readonly Candidate[])[] = [];
  for (let i = 0; i < candidates.length; i += size) queue.push(candidates.slice(i, i + size));
  let budget = MAX_GROUP_SEARCHES;
  while (queue.length) {
    const round = queue.slice(0, budget);
    for (const c of queue.slice(budget).flat()) out.set(c.value, null);
    budget -= round.length;
    const ns = await Promise.all(
      round.map((g) => run(() => count(g.length === 1 ? (g[0]?.add ?? "") : g.map((c) => `(${c.add})`).join(" OR ")))),
    );
    queue = [];
    round.forEach((g, i) => {
      const n = ns[i] ?? null;
      if (n === 0 || g.length === 1) for (const c of g) out.set(c.value, n);
      else queue.push(g.slice(0, Math.ceil(g.length / 2)), g.slice(Math.ceil(g.length / 2)));
    });
  }
  return out;
}

/**
 * How many tickets of the whole query each value covers, summed over the sites' searches: the
 * first MAX_COUNTED_VALUES one by one, the rest in groups (see countInGroups). Where a site can't
 * count a value, or fails to, its `searched` tickets stand in (a lower bound, as they're part of
 * its query) and the count isn't exact.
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
  const unique = [...new Set(values)];
  const { accounts: ids, unsettled } =
    field === "assignee"
      ? await lookUpAssignees(
          source,
          sites,
          searches.map((s) => s.siteId),
          unique,
          accounts,
          run,
        )
      : { accounts, unsettled: {} };
  const dialectOf = new Map(sites.map((s) => [s.id, searchDialectOf(s)]));
  const clashing = byName.has(field) ? namesClashingInCase(unique) : new Set<string>();
  // Each search's count of each value.
  const perSearch = await Promise.all(
    searches.map(async ({ siteId, query }): Promise<Map<string, number | null>> => {
      const dialect = dialectOf.get(siteId) ?? "jql";
      const isGitHub = dialect !== "jql";
      const count = async (add: string): Promise<number | null> => {
        try {
          return await source.countByJql(siteId, isGitHub ? combineGitHubQuery(query, add) : combineJql(query, add));
        } catch {
          return null;
        }
      };
      const out = new Map<string, number | null>();
      const singles: Candidate[] = [];
      const grouped: Candidate[] = [];
      unique.forEach((value, i) => {
        const clause = valueClause(field, value, dialect, own(ids, siteId));
        if (clause === "none") out.set(value, 0);
        // A clash: the sites would count both spellings for each, where the filters show each its own.
        else if (clause === null || clashing.has(value)) out.set(value, null);
        else (i < MAX_COUNTED_VALUES ? singles : grouped).push({ value, add: clause.add });
      });
      const ns = await Promise.all(singles.map((c) => run(() => count(c.add))));
      singles.forEach((c, i) => out.set(c.value, ns[i] ?? null));
      for (const [v, n] of await countInGroups(count, grouped, isGitHub, run)) out.set(v, n);
      return out;
    }),
  );
  const siteIds = [...new Set(searches.map((s) => s.siteId))];
  return Object.fromEntries(
    unique.map((value): [string, ValueCount] => [
      value,
      siteIds
        .map((siteId): ValueCount => {
          const ns = searches.flatMap((s, i) => (s.siteId === siteId ? [perSearch[i]?.get(value) ?? null] : []));
          const sum = ns.reduce<number>((a, n) => a + (n ?? 0), 0);
          // A name the site's lookup couldn't settle may have accounts it didn't find: at least `sum`.
          const settled = !own(unsettled, siteId)?.includes(value);
          if (settled && ns.every((n) => n !== null)) return { n: sum, exact: true };
          const seen = searched.filter((x) => x.siteId === siteId && FIELD_VALUE[field](x) === value).length;
          return { n: Math.max(sum, seen), exact: false };
        })
        .reduce((a, b) => ({ n: a.n + b.n, exact: a.exact && b.exact }), { n: 0, exact: true }),
    ]),
  );
}
