import { useEffect, useState } from "react";
import type { SiteConfig } from "../config/types";
import { fetchFilterValues, type ServerFilterValues } from "../data/filterValues";
import type { JiraSource } from "../data/JiraSource";
import type { RawSiteData } from "../data/jiraTypes";
import type { SiteSearch } from "../data/MultiSiteLoader";
import type { GraphNode } from "../graph/types";

/**
 * The values the sites list for a search's tickets (see fetchFilterValues), once they answer: asked
 * again for each new search, and undefined while asking or when `searched` is undefined.
 */
export function useServerFilterValues(
  source: JiraSource,
  searched: Readonly<{ nodes: readonly GraphNode[]; data: readonly RawSiteData[]; searches?: readonly SiteSearch[] }> | undefined,
  sites: readonly SiteConfig[],
): ServerFilterValues | undefined {
  const [answer, setAnswer] = useState<{ for: typeof searched; values: ServerFilterValues } | null>(null);
  // Drop the last answer once there's no search, so it doesn't keep that search's tickets in memory.
  if (!searched && answer !== null) setAnswer(null);
  useEffect(() => {
    if (!searched) return undefined;
    let cancelled = false;
    void fetchFilterValues(source, searched.nodes, searched.data, sites, searched.searches).then((values) => {
      if (!cancelled) setAnswer({ for: searched, values });
    });
    return (): void => {
      cancelled = true;
    };
  }, [source, searched, sites]);
  return searched && answer?.for === searched ? answer.values : undefined;
}
