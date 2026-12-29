import { defined, getOrThrow } from "../lib/guards";
import { findCycles } from "./cycles";
import { outermostFolded } from "./hierarchy";
import type { Insights } from "./insights";
import type { EpicRollup, Graph, GraphEdge, GraphNode, StatusCategory } from "./types";

export const summaryUid = (epicUid: string): string => `epic-summary:${epicUid}`;

export type CollapsedGraph = {
  graph: Graph;
  /** Original issue uid -> the node it is shown as (itself, its epic's summary, or its folded parent). */
  shownAs: ReadonlyMap<string, string>;
  /** Original edge id -> the edge it is drawn as (itself, or a combined one); absent when it's inside one node. */
  edgeShownAs: ReadonlyMap<string, string>;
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
      ...counts(ms, insights),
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
      // So a folded parent of the epic (an Initiative) still folds it in.
      ...(epic?.parentUid === undefined ? {} : { parentUid: epic.parentUid }),
      rollup,
    };
  });

  const nodes = [...graph.nodes.filter((n) => shownAs.get(n.uid) === n.uid), ...summaries];
  return { ...foldEdges(graph, nodes, shownAs), shownAs };
}

/**
 * The graph of `nodes` (what's drawn once folded), with `graph`'s links redrawn between the nodes
 * their ends are shown as. Links that now share both ends and a kind, at least one of them moved
 * there by folding, become one combined edge counting the links and how many are still open
 * (blocker not Done); links inside one node disappear. Cycles are recomputed on the result.
 * Also returns which edge each of `graph`'s edges is drawn as.
 */
function foldEdges(
  graph: Graph,
  nodes: GraphNode[],
  shownAs: ReadonlyMap<string, string>,
): { graph: Graph; edgeShownAs: Map<string, string> } {
  const byUid = new Map(graph.nodes.map((n) => [n.uid, n]));
  const groups = new Map<string, { source: string; target: string; edges: GraphEdge[]; moved: boolean }>();
  for (const e of graph.edges) {
    const [s, t] = [getOrThrow(shownAs, e.source), getOrThrow(shownAs, e.target)];
    if (s === t) continue; // inside one folded node
    const key = JSON.stringify([e.kind, s, t]);
    const group = groups.get(key) ?? { source: s, target: t, edges: [], moved: false };
    groups.set(key, { ...group, edges: [...group.edges, e], moved: group.moved || s !== e.source || t !== e.target });
  }
  const edges: GraphEdge[] = [];
  const edgeShownAs = new Map<string, string>();
  for (const { source, target, edges: members, moved } of groups.values()) {
    if (!moved) {
      // Nothing folded into either end: each link draws as itself.
      for (const e of members) edgeShownAs.set(e.id, e.id);
      edges.push(...members);
      continue;
    }
    const first = members[0];
    const id = `agg:${first.kind}:${source}->${target}`;
    // An edge already combined (by an epic fold) brings its own counts.
    const links = members.reduce((n, e) => n + (e.aggregate?.links ?? 1), 0);
    const open = members.reduce((n, e) => n + (e.aggregate?.open ?? (byUid.get(e.source)?.statusCategory !== "done" ? 1 : 0)), 0);
    for (const e of members) edgeShownAs.set(e.id, id);
    edges.push({
      id,
      source,
      target,
      kind: first.kind,
      linkType: first.linkType,
      linkId: id,
      crossSite: members.some((e) => e.crossSite),
      aggregate: { links, open },
    });
  }
  return { graph: { nodes, edges, ...findCycles(nodes, edges) }, edgeShownAs };
}

/**
 * Folds the parents in `collapsed` over their sub-issues (at any depth): each stays as its own card,
 * now carrying a `rollup` of the issues folded into it, and those issues are shown as it. A parent
 * inside another folded parent folds into the outer one. Links are combined as `collapseEpics` does.
 * `unfolded` is the graph before any epic folds, where a folded epic's own issue is looked up.
 */
export function collapseParents(graph: Graph, insights: Insights, collapsed: ReadonlySet<string>, unfolded: Graph = graph): CollapsedGraph {
  const issueByUid = new Map(unfolded.nodes.map((n) => [n.uid, n]));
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
    // A folded epic's summary stands for the epic and its issues.
    const uids = ms.flatMap((m) => (m.rollup ? [m.rollup.epicUid, ...m.rollup.members] : [m.uid]));
    const issues = uids.flatMap((uid) => {
      const issue = issueByUid.get(uid);
      return issue && !issue.ghost ? [issue] : [];
    });
    const rollup: EpicRollup = { epicUid: n.uid, parent: true, members: uids, ...counts(issues, insights) };
    return [{ ...n, rollup }];
  });
  return { ...foldEdges(graph, nodes, shownAs), shownAs };
}

/** A rollup's tallies over the loaded issues it stands for. */
function counts(issues: readonly GraphNode[], insights: Insights): Pick<EpicRollup, "memberNodes" | "done" | "blocked" | "aging"> {
  return {
    memberNodes: issues,
    done: issues.filter((m) => m.statusCategory === "done").length,
    blocked: issues.filter((m) => insights.blocked.has(m.uid)).length,
    aging: issues.filter((m) => insights.aging.has(m.uid)).length,
  };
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
  const parents = collapseParents(epics?.graph ?? graph, insights, foldedParents, graph);
  if (!epics) return parents;
  const shownAs = new Map([...epics.shownAs].map(([uid, shown]) => [uid, parents.shownAs.get(shown) ?? shown]));
  const edgeShownAs = new Map(
    [...epics.edgeShownAs].flatMap(([id, shown]) => {
      const final = parents.edgeShownAs.get(shown);
      return final === undefined ? [] : [[id, final] as const];
    }),
  );
  return { graph: parents.graph, shownAs, edgeShownAs };
}
