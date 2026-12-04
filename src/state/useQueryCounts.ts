import { useEffect, useRef, useState } from "react";

/** One site's search to count: what the query editor would run there. */
export type QueryToCount = Readonly<{ siteId: string; query: string }>;

/** Each site's count once they're all in: null for a site that couldn't count (or has nothing to run). */
export type QueryCounts = Readonly<Record<string, number | null>>;

/** How long typing must pause before counting, so each keystroke doesn't ask every site. */
export const COUNT_DELAY_MS = 600;

/**
 * Counts each site's query once `delayMs` passes without a newer call, then reports all of them
 * together. A site's failure counts as null, not as the whole count failing. Returns a stop
 * function: after it, nothing is reported.
 */
export function startQueryCounts(
  queries: readonly QueryToCount[],
  count: (siteId: string, query: string) => Promise<number>,
  onCounts: (counts: QueryCounts) => void,
  delayMs = COUNT_DELAY_MS,
): () => void {
  let stopped = false;
  const timer = setTimeout(() => {
    void Promise.all(
      queries.map(async ({ siteId, query }): Promise<[string, number | null]> => {
        if (!query) return [siteId, null];
        try {
          return [siteId, await count(siteId, query)];
        } catch {
          return [siteId, null];
        }
      }),
    ).then((entries) => {
      if (!stopped) onCounts(Object.fromEntries(entries));
    });
  }, delayMs);
  return (): void => {
    stopped = true;
    clearTimeout(timer);
  };
}

/** The counts for `queries` while `enabled`: undefined while counting (or off). */
export function useQueryCounts(
  queries: readonly QueryToCount[],
  count: ((siteId: string, query: string) => Promise<number>) | undefined,
  enabled: boolean,
): QueryCounts | undefined {
  // Counted again only when what would run changes, not on every new array of the same queries.
  const key = JSON.stringify(queries);
  const latest = useRef(queries);
  latest.current = queries;
  const [result, setResult] = useState<{ key: string; counts: QueryCounts } | null>(null);
  useEffect(() => {
    if (!enabled || !count) return undefined;
    return startQueryCounts(latest.current, count, (counts) => {
      setResult({ key, counts });
    });
  }, [key, count, enabled]);
  return enabled && result?.key === key ? result.counts : undefined;
}

/** The total of the counts, or null unless every site counted. */
export const totalOf = (counts: QueryCounts): number | null =>
  Object.values(counts).reduce<number | null>((sum, n) => (sum === null || n === null ? null : sum + n), 0);
