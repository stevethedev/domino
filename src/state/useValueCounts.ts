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
  /** Counts the filter's values on the sites, once per search (later asks are ignored). */
  request: (field: CountField, values: readonly string[]) => void;
  /** Whether the counts are the sites' estimates (Jira's are) rather than exact. */
  estimated: boolean;
}>;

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
  const asked = useRef<{ for: typeof searches; fields: Set<CountField> }>({ for: searches, fields: new Set() });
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
        asked.current = { for: searches, fields: new Set() };
        current.current = searches;
      }
      if (asked.current.fields.has(field)) return;
      asked.current.fields.add(field);
      const { source: src, sites: s, accounts: a, searched: seen } = latest.current;
      const run: CountRunner = (task) => limit(() => (current.current === searches ? task() : Promise.resolve(null)));
      void countValues(src, searches, s, field, values, a, seen, run).then((result) => {
        if (current.current !== searches) return; // the search changed, or the counter went away
        setCounts((cur) => ({ for: searches, byField: { ...(cur.for === searches ? cur.byField : {}), [field]: result } }));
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
