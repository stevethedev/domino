import pLimit, { type LimitFunction } from "p-limit";
import { siteKindOf, type SiteConfig } from "../config/types";
import type { StatusCategory } from "../graph/types";
import { NO_PRIORITY, UNASSIGNED } from "../graph/visible";
import { combineGitHubQuery } from "./github/query";
import type { JiraSource } from "./JiraSource";
import { combineJql } from "./jqlPresets";
import type { SiteSearch } from "./MultiSiteLoader";
import type { AssigneeAccounts } from "./narrowQuery";

/** A filter whose values can be counted on the sites. */
export type CountField = "category" | "status" | "type" | "assignee" | "priority";

/** Each value's count on the whole query: null where some site couldn't count it. */
export type ValueCounts = Readonly<Record<string, number | null>>;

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
      const ids = Object.hasOwn(accounts, value) ? accounts[value] : [];
      return ids.length ? { add: `assignee in (${ids.map(jqlString).join(", ")})` } : null;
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
      // Issues can carry the organization's own issue types, so only pull requests are exact.
      return value === "Pull request" ? { add: "is:pr" } : null;
    case "priority":
      return value === NO_PRIORITY ? { add: "" } : "none";
    case "assignee":
      // The filters look at a ticket's first assignee; `assignee:` would match any of them.
      return null;
  }
}

/** Runs one site's count of one value: a limit, so a search's counts share one bound. */
export type CountRunner = (count: () => Promise<number | null>) => Promise<number | null>;

/** One search's counts, every filter's, share this: at most CONCURRENCY requests at a time. */
export const countLimit = (): LimitFunction => pLimit(CONCURRENCY);

/** Whether counts on these searches are estimates: Jira's are (approximate-count); GitHub's are exact. */
export function countsAreEstimates(searches: readonly SiteSearch[], sites: readonly SiteConfig[]): boolean {
  const kindOf = new Map(sites.map((s) => [s.id, siteKindOf(s)]));
  return searches.some((s) => kindOf.get(s.siteId) !== "github");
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
 * first MAX_COUNTED_VALUES values). A value some site can't count, or fails to, is null.
 */
export async function countValues(
  source: JiraSource,
  searches: readonly SiteSearch[],
  sites: readonly SiteConfig[],
  field: CountField,
  values: readonly string[],
  accounts: Readonly<Record<string, AssigneeAccounts>> = {},
  run: CountRunner = countLimit(),
): Promise<ValueCounts> {
  const counted = values.slice(0, MAX_COUNTED_VALUES);
  const kindOf = new Map(sites.map((s) => [s.id, siteKindOf(s)]));
  const clashing = byName.has(field) ? namesClashingInCase(values) : new Set<string>();
  const tasks = counted.flatMap((value) =>
    searches.map(({ siteId, query }) => async (): Promise<number | null> => {
      const isGitHub = kindOf.get(siteId) === "github";
      // The sites would count both spellings for each, where the filters show each its own.
      if (clashing.has(value)) return null;
      const clause = valueClause(field, value, isGitHub, accounts[siteId]);
      if (clause === "none") return 0;
      if (clause === null) return null;
      try {
        return await source.countByJql(siteId, isGitHub ? combineGitHubQuery(query, clause.add) : combineJql(query, clause.add));
      } catch {
        return null;
      }
    }),
  );
  const results = await Promise.all(tasks.map((task) => run(task)));
  return Object.fromEntries(
    counted.map((value, v) => {
      const perSite = results.slice(v * searches.length, (v + 1) * searches.length);
      return [value, perSite.reduce<number | null>((sum, n) => (sum === null || n === null ? null : sum + n), 0)];
    }),
  );
}
