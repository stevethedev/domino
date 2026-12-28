import { defined, getOrThrow } from "../lib/guards";
import { findCycles } from "./cycles";
import { outermostFolded } from "./hierarchy";
import type { Insights } from "./insights";
import type { EpicRollup, Graph, GraphEdge, GraphNode, StatusCategory } from "./types";

export const summaryUid = (epicUid: string): string => `epic-summary:${epicUid}`;

export type CollapsedGraph = {
  graph: Graph;
  /** Original issue uid -> the node it is shown as (itself, or its epic's summary). */
  shownAs: ReadonlyMap<string, string>;
};

function rollupCategory(members: readonly GraphNode[]): StatusCategory {
  if (members.length && members.every((m) => m.statusCategory === "done")) return "done";
  if (members.some((m) => m.statusCategory === "inprogress" || m.statusCategory === "done")) return "inprogress";
  return "todo";
}

/**
 * Folds the epics in `collapsed`: each becomes one summary node standing for its loaded issues
 * (and the epic itself), carrying the epic as its own `epic` so it stays in the epic's lane.
 * Links between different nodes are combined into one edge per direction and kind, counting the
 * links and how many are still open (blocker not Done); links inside a folded epic disappear.
 * Every other issue stays as it is, so nothing is hidden. Cycles are recomputed on the result.
 */
export function collapseEpics(graph: Graph, insights: Insights, collapsed: ReadonlySet<string>): CollapsedGraph {
  const byUid = new Map(graph.nodes.map((n) => [n.uid, n]));
  const shownAs = new Map<string, string>();
  const members = new Map<string, GraphNode[]>();
  for (const n of graph.nodes) {
    const epicUid = n.ghost ? undefined : n.epic?.uid;
    if (!epicUid || !collapsed.has(epicUid)) {
      shownAs.set(n.uid, n.uid);
      continue;
    }
    shownAs.set(n.uid, summaryUid(epicUid));
    if (n.uid !== epicUid) members.set(epicUid, [...(members.get(epicUid) ?? []), n]);
    else if (!members.has(epicUid)) members.set(epicUid, []);
  }
  // An epic that's only present as a ghost (linked, not loaded) folds into its summary too.
  for (const epicUid of members.keys()) {
    if (byUid.get(epicUid)?.ghost) shownAs.set(epicUid, summaryUid(epicUid));
  }

  const summaries: GraphNode[] = [...members].map(([epicUid, ms]) => {
    const node = byUid.get(epicUid);
    const epic = node && !node.ghost ? node : undefined; // ghosts carry no epic ref
    const ref = defined(epic?.epic ?? ms.find((m) => m.epic)?.epic, `epic ref for ${epicUid}`);
    const site = epic ?? ms[0];
    const rollup: EpicRollup = {
      epicUid,
      members: ms.map((m) => m.uid),
      done: ms.filter((m) => m.statusCategory === "done").length,
      blocked: ms.filter((m) => insights.blocked.has(m.uid)).length,
      aging: ms.filter((m) => insights.aging.has(m.uid)).length,
    };
    // With no loaded children, the epic's own status is the best signal.
    const category = ms.length ? rollupCategory(ms) : (epic?.statusCategory ?? "todo");
    const statusName =
      !ms.length && epic ? epic.statusName : category === "done" ? "Done" : category === "inprogress" ? "In Progress" : "To Do";
    return {
      uid: summaryUid(epicUid),
      siteId: site.siteId,
      siteLabel: site.siteLabel,
      siteColor: site.siteColor,
      key: ref.key,
      summary: ref.summary ?? epic?.summary ?? ref.key,
      issueType: "Epic",
      statusName,
      statusCategory: category,
      url: ref.url,
      ghost: false,
      epic: ref,
      rollup,
    };
  });

  const nodes = [...graph.nodes.filter((n) => shownAs.get(n.uid) === n.uid), ...summaries];
  return { graph: foldEdges(graph, nodes, shownAs), shownAs };
}

/**
 * The graph of `nodes` (what's drawn once folded), with `graph`'s links redrawn between the nodes
 * their ends are shown as: links between different nodes combine into one edge per direction and
 * kind, counting the links and how many are still open (blocker not Done); links inside one node
 * disappear. Cycles are recomputed on the result.
 */
function foldEdges(graph: Graph, nodes: GraphNode[], shownAs: ReadonlyMap<string, string>): Graph {
  const byUid = new Map(graph.nodes.map((n) => [n.uid, n]));
  const kept: GraphEdge[] = [];
  const combined = new Map<string, GraphEdge>();
  for (const e of graph.edges) {
    const [s, t] = [getOrThrow(shownAs, e.source), getOrThrow(shownAs, e.target)];
    if (s === t) continue; // inside one epic
    if (s === e.source && t === e.target) {
      kept.push(e);
      continue;
    }
    const id = `agg:${e.kind}:${s}->${t}`;
    // An edge already combined (by an epic fold) brings its own counts.
    const open = e.aggregate?.open ?? (byUid.get(e.source)?.statusCategory !== "done" ? 1 : 0);
    const links = e.aggregate?.links ?? 1;
    const prev = combined.get(id);
    combined.set(id, {
      id,
      source: s,
      target: t,
      kind: e.kind,
      linkType: e.linkType,
      linkId: id,
      crossSite: (prev?.crossSite ?? false) || e.crossSite,
      aggregate: { links: (prev?.aggregate?.links ?? 0) + links, open: (prev?.aggregate?.open ?? 0) + open },
    });
  }

  const edges = [...kept, ...combined.values()];
  return { nodes, edges, ...findCycles(nodes, edges) };
}

/**
 * Folds the parents in `collapsed` over their sub-issues (at any depth): each stays as its own card,
 * now carrying a `rollup` of the issues folded into it, and those issues are shown as it. A parent
 * inside another folded parent folds into the outer one. Links are combined as `collapseEpics` does.
 */
export function collapseParents(graph: Graph, insights: Insights, collapsed: ReadonlySet<string>): CollapsedGraph {
  const into = outermostFolded(
    graph.nodes.filter((n) => !n.ghost),
    collapsed,
  );
  const shownAs = new Map(graph.nodes.map((n) => [n.uid, into.get(n.uid) ?? n.uid]));
  const members = new Map<string, GraphNode[]>();
  for (const n of graph.nodes) {
    const parent = into.get(n.uid);
    if (parent !== undefined) members.set(parent, [...(members.get(parent) ?? []), n]);
  }
  const nodes = graph.nodes.flatMap((n): GraphNode[] => {
    if (into.has(n.uid)) return [];
    const ms = members.get(n.uid);
    if (!ms) return [n];
    const rollup: EpicRollup = {
      epicUid: n.uid,
      parent: true,
      members: ms.map((m) => m.uid),
      done: ms.filter((m) => m.statusCategory === "done").length,
      blocked: ms.filter((m) => insights.blocked.has(m.uid)).length,
      aging: ms.filter((m) => insights.aging.has(m.uid)).length,
    };
    return [{ ...n, rollup }];
  });
  return { graph: foldEdges(graph, nodes, shownAs), shownAs };
}

/** Epic folds, then parent folds on what they leave: one graph, and where each loaded issue ends up. */
export function collapseAll(
  graph: Graph,
  insights: Insights,
  foldedEpics: ReadonlySet<string>,
  foldedParents: ReadonlySet<string>,
): CollapsedGraph | null {
  if (foldedEpics.size === 0 && foldedParents.size === 0) return null;
  const epics = foldedEpics.size > 0 ? collapseEpics(graph, insights, foldedEpics) : null;
  if (foldedParents.size === 0) return epics;
  const parents = collapseParents(epics?.graph ?? graph, insights, foldedParents);
  if (!epics) return parents;
  const shownAs = new Map([...epics.shownAs].map(([uid, shown]) => [uid, parents.shownAs.get(shown) ?? shown]));
  return { graph: parents.graph, shownAs };
}

/** The id an original edge is drawn under after collapsing (itself, or the combined edge). */
export function shownEdgeId(e: GraphEdge, shownAs: ReadonlyMap<string, string>): string | undefined {
  const [s, t] = [shownAs.get(e.source) ?? e.source, shownAs.get(e.target) ?? e.target];
  if (s === t) return undefined;
  return s === e.source && t === e.target ? e.id : `agg:${e.kind}:${s}->${t}`;
}
