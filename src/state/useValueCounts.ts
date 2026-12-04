import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SiteConfig } from "../config/types";
import type { JiraSource } from "../data/JiraSource";
import type { SiteSearch } from "../data/MultiSiteLoader";
import type { AssigneeAccounts } from "../data/narrowQuery";
import type { GraphNode } from "../graph/types";
import { countValues, type CountField, type ValueCounts } from "../data/valueCounts";

export type ValueCounter = Readonly<{
  /** A filter's counts once in; undefined until asked for, and while counting. */
  countsOf: (field: CountField) => ValueCounts | undefined;
  /** Counts the filter's values on the sites, once per search (later asks are ignored). */
  request: (field: CountField, values: readonly string[]) => void;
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
  const latest = useRef({ source, sites, accounts, searched });
  useEffect(() => {
    latest.current = { source, sites, accounts, searched };
  });
  useEffect(() => {
    asked.current = { for: searches, fields: new Set() };
  }, [searches]);
  const request = useCallback(
    (field: CountField, values: readonly string[]): void => {
      if (!searches) return;
      if (asked.current.for !== searches || asked.current.fields.has(field)) return;
      asked.current.fields.add(field);
      const { source: src, sites: s, accounts: a, searched: seen } = latest.current;
      void countValues(src, searches, s, field, values, a, seen).then((result) => {
        if (asked.current.for !== searches) return; // a newer search started over
        setCounts((cur) => ({ for: searches, byField: { ...(cur.for === searches ? cur.byField : {}), [field]: result } }));
      });
    },
    [searches],
  );
  const byField = counts.for === searches ? counts.byField : undefined;
  return useMemo(() => (searches ? { countsOf: (field) => byField?.[field], request } : undefined), [searches, byField, request]);
}
