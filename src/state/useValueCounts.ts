import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SiteConfig } from "../config/types";
import type { JiraSource } from "../data/JiraSource";
import type { SiteSearch } from "../data/MultiSiteLoader";
import type { AssigneeAccounts } from "../data/narrowQuery";
import type { GraphNode } from "../graph/types";
import { countLimit, countsAreEstimates, countValues, type CountField, type CountRunner, type ValueCounts } from "../data/valueCounts";

export type ValueCounter = Readonly<{
  /** A filter's counts once in; undefined until asked for, and while counting. */
  countsOf: (field: CountField) => ValueCounts | undefined;
  /** Counts the filter's values on the sites, once per search, and again when an ask brings new ones. */
  request: (field: CountField, values: readonly string[]) => void;
  /** Whether the counts are the sites' estimates (Jira's are) rather than exact. */
  estimated: boolean;
}>;

/**
 * What to count for a field asked for `values`, when `counted` were counted already: every value,
 * the new with the old (a name clash spans them all), or null when none is new.
 */
export function valuesToCount(counted: ReadonlySet<string> | undefined, values: readonly string[]): string[] | null {
  if (counted && values.every((v) => counted.has(v))) return null;
  return [...new Set([...(counted ?? []), ...values])];
}

/**
 * A count again over `prev`: where it fell back to the tickets searched (the sites failed it) for a
 * value the sites counted before, the sites' earlier count stays.
 */
export function keepCounted(prev: ValueCounts | undefined, next: ValueCounts): ValueCounts {
  return Object.fromEntries(
    Object.entries(next).map(([value, count]) => {
      const before = prev && Object.hasOwn(prev, value) ? prev[value] : undefined;
      return [value, !count.exact && before?.exact ? before : count];
    }),
  );
}

/**
 * Counts filter values on the whole query, per filter, when asked for (a menu opening): undefined
 * when there are no `searches` to count on. A new search starts over, and drops counts still
 * coming in for the old one.
 */
export function useValueCounts(
  source: JiraSource,
  searches: readonly SiteSearch[] | undefined,
  sites: readonly SiteConfig[],
  accounts: Readonly<Record<string, AssigneeAccounts>>,
  /** The tickets searched: they stand in where a site can't count a value. */
  searched: readonly GraphNode[],
): ValueCounter | undefined {
  const [counts, setCounts] = useState<{ for: typeof searches; byField: Partial<Record<CountField, ValueCounts>> }>({
    for: searches,
    byField: {},
  });
  // Per field, the values last asked to count: a later ask with new ones (the sites' own list
  // arriving after the menu opened) counts again, and only the latest ask's counts are kept.
  const asked = useRef<{ for: typeof searches; fields: Map<CountField, ReadonlySet<string>> }>({ for: searches, fields: new Map() });
  // Layout effects, which run before any passive one: a menu's effect can ask for counts in the
  // same commit that brings new accounts (or a new search), and must see them.
  const latest = useRef({ source, sites, accounts, searched });
  useLayoutEffect(() => {
    latest.current = { source, sites, accounts, searched };
  });
  // The search counts are for now: a count still queued or coming in for any other is dropped.
  const current = useRef(searches);
  useLayoutEffect(() => {
    current.current = searches;
    return (): void => {
      current.current = undefined;
    };
  }, [searches]);
  // One limit for all of a search's counts; a count that starts after a new search is skipped.
  const limit = useMemo(() => countLimit(), [searches]);
  const request = useCallback(
    (field: CountField, values: readonly string[]): void => {
      if (!searches) return;
      // A new search starts over here, not in an effect: a menu's effect can ask before this hook's runs.
      if (asked.current.for !== searches) {
        asked.current = { for: searches, fields: new Map() };
        current.current = searches;
      }
      const toCount = valuesToCount(asked.current.fields.get(field), values);
      if (!toCount) return;
      const ask = new Set(toCount);
      asked.current.fields.set(field, ask);
      const { source: src, sites: s, accounts: a, searched: seen } = latest.current;
      // A count for another search, or for an ask superseded by one with more values, is skipped.
      const run: CountRunner = (task) =>
        limit(() => (current.current === searches && asked.current.fields.get(field) === ask ? task() : Promise.resolve(null)));
      void countValues(src, searches, s, field, toCount, a, seen, run).then((result) => {
        if (current.current !== searches) return; // the search changed, or the counter went away
        if (asked.current.fields.get(field) !== ask) return; // asked again with more values since
        setCounts((cur) => {
          const byField = cur.for === searches ? cur.byField : {};
          return { for: searches, byField: { ...byField, [field]: keepCounted(byField[field], result) } };
        });
      });
    },
    [searches, limit],
  );
  const estimated = useMemo(() => (searches ? countsAreEstimates(searches, sites) : false), [searches, sites]);
  const byField = counts.for === searches ? counts.byField : undefined;
  return useMemo(
    () => (searches ? { countsOf: (field) => byField?.[field], request, estimated } : undefined),
    [searches, byField, request, estimated],
  );
}
