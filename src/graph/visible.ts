import type { Graph, GraphEdge, GraphNode, LinkKind, StatusCategory } from "./types";

export type LinkFilters = Readonly<Record<LinkKind, boolean> & { crossSite: boolean }>;

/**
 * Which issues to hide from the views. Each list names what's hidden (empty = show all), so new
 * assignees or types arriving with a refresh show up instead of being silently filtered out.
 */
export type IssueFilters = Readonly<{
  hiddenCategories: readonly StatusCategory[];
  /** Status names, across sites ("In Review" hides it on every site that has one). */
  hiddenStatuses: readonly string[];
  hiddenTypes: readonly string[];
  /** Assignee display names; `UNASSIGNED` for issues with no assignee. */
  hiddenAssignees: readonly string[];
  /** Priority names; `NO_PRIORITY` for issues with no priority. */
  hiddenPriorities: readonly string[];
  /** Reporter (GitHub: author) display names; `NO_REPORTER` for issues without one. */
  hiddenReporters: readonly string[];
  /** Release (GitHub: milestone) names, across sites; `NO_RELEASE` for issues in none. */
  hiddenReleases: readonly string[];
  /** Jira project keys and GitHub `owner/repo`s (see `projectOf`). */
  hiddenProjects: readonly string[];
}>;

export const UNASSIGNED = "";
export const NO_PRIORITY = "";
export const NO_REPORTER = "";
export const NO_RELEASE = "";
export const NO_ISSUE_FILTERS: IssueFilters = {
  hiddenCategories: [],
  hiddenStatuses: [],
  hiddenTypes: [],
  hiddenAssignees: [],
  hiddenPriorities: [],
  hiddenReporters: [],
  hiddenReleases: [],
  hiddenProjects: [],
};

/** Every list of hidden values, in a fixed order. */
export const HIDDEN_LISTS = [
  "hiddenCategories",
  "hiddenStatuses",
  "hiddenTypes",
  "hiddenAssignees",
  "hiddenPriorities",
  "hiddenReporters",
  "hiddenReleases",
  "hiddenProjects",
] as const satisfies readonly (keyof IssueFilters)[];

/** The project a ticket is in, from its key: `CORE` for `CORE-12`, `owner/repo` for `owner/repo#12`. */
export function projectOf(key: string): string {
  const hash = key.lastIndexOf("#");
  if (hash > 0) return key.slice(0, hash);
  const dash = key.lastIndexOf("-");
  return dash > 0 ? key.slice(0, dash) : key;
}

/** The release names a filter puts an issue under: each it's planned for, or `NO_RELEASE`. */
export const releaseNamesOf = (n: GraphNode): readonly string[] =>
  n.releases?.length ? [...new Set(n.releases.map((r) => r.name))] : [NO_RELEASE];

/**
 * `hideImplied`: drop blocking links a longer drawn chain already implies (A→C when A→B→C is drawn).
 */
export type ViewFilters = LinkFilters & Readonly<{ issues: IssueFilters; hideImplied: boolean }>;

export const hasIssueFilters = (f: IssueFilters): boolean => HIDDEN_LISTS.some((list) => f[list].length > 0);

/**
 * Whether an issue passes the issue filters. Epic-map summary cards always do (they stand for many
 * issues); a parent folded over its sub-issues does when it or any issue folded into it does, so
 * folding never hides an issue the filters keep.
 */
export function passesIssueFilters(n: GraphNode, f: IssueFilters): boolean {
  if (!n.rollup) return passesOwnFields(n, f);
  return !n.rollup.parent || passesOwnFields(n, f) || n.rollup.memberNodes.some((m) => passesOwnFields(m, f));
}

/**
 * Whether an issue's own fields pass the issue filters. Ghosts have no loaded assignee, reporter or
 * releases and often no priority, so only status, type and project apply to them (the other menus
 * list only loaded issues' values). An issue in several releases shows while any of them does.
 */
function passesOwnFields(n: GraphNode, f: IssueFilters): boolean {
  if (
    f.hiddenCategories.includes(n.statusCategory) ||
    f.hiddenStatuses.includes(n.statusName) ||
    f.hiddenTypes.includes(n.issueType) ||
    f.hiddenProjects.includes(projectOf(n.key))
  )
    return false;
  if (n.ghost) return true;
  return (
    !f.hiddenAssignees.includes(n.assigneeName ?? UNASSIGNED) &&
    !f.hiddenPriorities.includes(n.priority?.name ?? NO_PRIORITY) &&
    !f.hiddenReporters.includes(n.reporterName ?? NO_REPORTER) &&
    releaseNamesOf(n).some((r) => !f.hiddenReleases.includes(r))
  );
}

/**
 * Blocking links that a longer chain of drawn blocking links already implies: A→C is implied when
 * C can be reached from A through at least one other drawn issue (A→B→…→C), so drawing it adds
 * nothing (a transitive reduction). Links in a blocking cycle are always kept, and chains run
 * only through the cycle-free part of the graph (`brokenEdgeIds` removed), where the reduction
 * is unique. Only the drawn `edges` count: if B is hidden, A→C is no longer implied.
 */
export function impliedEdgeIds(edges: readonly GraphEdge[], graph: Pick<Graph, "cycleEdgeIds" | "brokenEdgeIds">): Set<string> {
  const chainEdges = edges.filter((e) => e.kind === "blocks" && e.source !== e.target && !graph.brokenEdgeIds.has(e.id));
  const next = new Map<string, Set<string>>();
  for (const e of chainEdges) next.set(e.source, (next.get(e.source) ?? new Set()).add(e.target));
  /** Whether `to` is reachable from `from` by a path that doesn't start with the direct link. */
  const reachableAround = (from: string, to: string): boolean => {
    const queue = [...(next.get(from) ?? [])].filter((n) => n !== to);
    const seen = new Set(queue);
    for (let v = queue.shift(); v !== undefined; v = queue.shift()) {
      for (const w of next.get(v) ?? []) {
        if (w === to) return true;
        if (!seen.has(w)) {
          seen.add(w);
          queue.push(w);
        }
      }
    }
    return false;
  };
  return new Set(chainEdges.filter((e) => !graph.cycleEdgeIds.has(e.id) && reachableAround(e.source, e.target)).map((e) => e.id));
}

/**
 * What the views draw: issues that pass the issue filters, links that pass the link filters and
 * join two drawn issues, and ghosts only while a drawn link still touches them (so hiding an
 * issue also drops ghosts that were only there through it). With `hideImplied`, blocking links a
 * longer drawn chain implies are left out too (`implied` counts them). Display only: the
 * insights and the timeline's schedule still use the whole graph.
 */
export type VisibleSubgraph = Readonly<{ nodes: readonly GraphNode[]; edges: readonly GraphEdge[]; implied: number }>;

// The graph, the timeline and the sidebar's counts all ask for the same graph and filters; the
// implied-link reduction is the costly part, so results are shared per graph (dropped with it).
const cache = new WeakMap<Graph, Map<string, VisibleSubgraph>>();

export function visibleSubgraph(graph: Graph, filters: ViewFilters): VisibleSubgraph {
  const key = JSON.stringify(filters);
  const byFilters = cache.get(graph) ?? new Map<string, VisibleSubgraph>();
  cache.set(graph, byFilters);
  const hit = byFilters.get(key);
  if (hit) return hit;
  const result = computeVisible(graph, filters);
  byFilters.set(key, result);
  return result;
}

function computeVisible(graph: Graph, filters: ViewFilters): VisibleSubgraph {
  const passing = new Set(graph.nodes.filter((n) => passesIssueFilters(n, filters.issues)).map((n) => n.uid));
  const edges = graph.edges.filter(
    (e) => filters[e.kind] && (filters.crossSite || !e.crossSite) && passing.has(e.source) && passing.has(e.target),
  );
  const touched = new Set(edges.flatMap((e) => [e.source, e.target]));
  const nodes = graph.nodes.filter((n) => passing.has(n.uid) && (!n.ghost || touched.has(n.uid)));
  const uids = new Set(nodes.map((n) => n.uid));
  const drawn = edges.filter((e) => uids.has(e.source) && uids.has(e.target));
  // An implied link's endpoints keep the links of the chain that implies it, so no node is orphaned.
  const implied = filters.hideImplied ? impliedEdgeIds(drawn, graph) : new Set<string>();
  return { nodes, edges: drawn.filter((e) => !implied.has(e.id)), implied: implied.size };
}
