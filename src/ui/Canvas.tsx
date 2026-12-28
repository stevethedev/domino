import { Background, Controls, getNodesBounds, MiniMap, Panel, ReactFlow, useReactFlow, useStoreApi, type Rect } from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { blockingChain } from "../graph/analysis";
import { collapseAll, shownEdgeId } from "../graph/collapse";
import { childrenByParent, descendantsOf } from "../graph/hierarchy";
import { previewOf, type LinkPreview, type Move } from "../graph/traverse";
import { emphasis, type Highlight, type HighlightScope, type Insights } from "../graph/insights";
import {
  CARD_HEIGHT,
  CARD_WIDTH,
  computeLayout,
  laneByAssignee,
  laneByEpic,
  laneByRelease,
  laneBySite,
  type CardOrder,
  type LaneFn,
  type Layout,
} from "../graph/layout";
import { orderWithSummaries, type SortBy } from "../graph/sort";
import type { Graph, GraphEdge, GraphNode } from "../graph/types";
import { visibleSubgraph, type ViewFilters } from "../graph/visible";
import { openExternal } from "../platform";
import { LinkEdge, type LinkFlowEdge } from "./edges/LinkEdge";
import { captureElement } from "./capture";
import { ExportMenu } from "./ExportMenu";
import { SortChip } from "./SortChip";
import { COMPACT_BELOW_ZOOM, IssueCard, SiteGroup, type IssueFlowNode, type IssueNodeData, type SiteGroupNode } from "./IssueCard";
import { isOneOf } from "../lib/guards";
import { prefersReducedMotion } from "../lib/motion";
import { isInCycle } from "../graph/cycles";
import { visibleCentreShift } from "./drawerOffset";
import { fitKeyOf, fitsLayout } from "./fitKey";
import { tabStopOf, useRovingStop } from "./useRovingStop";
import { viewTabStop } from "./viewItems";
import { frameQueue } from "./frameQueue";
import { awaitsIdentities, FIT_PADDING, firstView, MIN_READABLE_ZOOM } from "./firstView";

/** How long cards may slide after a sort change; longer than `--duration-base` so the slide finishes. */
const RESORT_MS = 400;

/** Margin around the graph in exports, in CSS pixels. */
const EXPORT_PADDING = 40;

/** Link and issue filters (display only; see visibleSubgraph). */
export type Filters = ViewFilters;
const GROUP_BY = ["none", "site", "epic", "assignee", "release"] as const;
export type GroupBy = (typeof GROUP_BY)[number];
export const isGroupBy = isOneOf(GROUP_BY);
/**
 * `highlightScope` narrows the highlight to the signed-in user's issues ("At a glance" for me).
 * `sort` orders cards within each column (and lanes), and Timeline rows.
 */
export type ViewOptions = { groupBy: GroupBy; highlight: Highlight; highlightScope: HighlightScope; sort: SortBy };

/** The lane function for a Group by choice; assignee lanes need the insights for their labels. */
export function lanesFor(groupBy: GroupBy, insights: Insights): LaneFn | undefined {
  switch (groupBy) {
    case "none":
      return undefined;
    case "site":
      return laneBySite;
    case "epic":
      return laneByEpic;
    case "assignee":
      return laneByAssignee(insights.holdingUpByAssignee);
    case "release":
      return laneByRelease;
  }
}

/** A finished layout together with the cards and links it was computed for. */
type Drawn = Readonly<{ layout: Layout; nodes: readonly GraphNode[]; edges: readonly GraphEdge[] }>;

const nodeTypes = { issue: IssueCard, siteGroup: SiteGroup };
type FlowNode = IssueFlowNode | SiteGroupNode;
const edgeTypes = { link: LinkEdge };

type MarkerKind = "edge" | "cycle" | "critical";
const MARKER_KINDS: readonly MarkerKind[] = ["edge", "cycle", "critical"];
const markerId = (k: MarkerKind): string => `domino-arrow-${k}`;

/** Arrowheads styled by CSS classes, so they follow the theme (React Flow's built-in markers take a fixed color). */
function ArrowMarkers(): ReactElement {
  return (
    <svg className="arrow-defs" aria-hidden="true">
      <defs>
        {MARKER_KINDS.map((k) => (
          <marker
            key={k}
            id={markerId(k)}
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="9"
            markerHeight="9"
            orient="auto-start-reverse"
          >
            <path d="M0,0 L10,5 L0,10 z" className={`arrowhead arrowhead-${k}`} />
          </marker>
        ))}
      </defs>
    </svg>
  );
}

export function Canvas({
  graph: loaded,
  insights,
  filters,
  view,
  showSiteBadges,
  foldedEpics,
  onToggleEpic,
  foldedParents,
  onFoldedParents,
  selectedUid,
  onSelect,
  onTraverse,
  linkPreview,
  scopeKey,
  stale,
  order,
  onClearSort,
}: {
  graph: Graph;
  insights: Insights;
  filters: Filters;
  view: ViewOptions;
  showSiteBadges: boolean;
  /** Epics folded into one summary card each (their lanes are collapsed while grouped by epic). */
  foldedEpics: ReadonlySet<string>;
  /** Folds or unfolds an epic's lane. */
  onToggleEpic: (epicUid: string) => void;
  /** Parents folded over their sub-issues (shared with the Timeline's folded rows). */
  foldedParents: ReadonlySet<string>;
  onFoldedParents: (next: ReadonlySet<string>) => void;
  /** The issue open in the details panel, if any. */
  selectedUid: string | null;
  onSelect: (uid: string) => void;
  onTraverse: (uid: string, move: Move) => boolean;
  /** Where the focused card's ← and → would go. */
  linkPreview: LinkPreview;
  /** The scope the graph belongs to: the view fits again when it changes. */
  scopeKey: string | null;
  /** Another scope is loading: this graph is the previous one, shown faded and not interactive. */
  stale: boolean;
  /** The user's sort (see `ticketComparator`); null keeps the dependency layout's own order. */
  order: CardOrder | null;
  /** Back to the natural order (the sort chip's ✕). */
  onClearSort: () => void;
}): ReactElement {
  const rf = useReactFlow();
  const store = useStoreApi();
  /** Says the first view is only part of the graph (see firstView), until the user moves or asks for all. */
  const [partNotice, setPartNotice] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const { lastFocused, onFocusItem } = useRovingStop(scopeKey);
  /** Re-fits the first view once identities arrive, if it was picked without them and the user hasn't moved since. */
  const identityRefit = useRef<(() => void) | null>(null);
  /** A layout's fit, waiting for its cards to be drawn. */
  const [pendingFit] = useState(() => frameQueue());
  /**
   * The view moved away from the first view: its notice no longer describes it, and it's never
   * re-fitted, nor fitted at all if the fit hasn't run yet (a pan to a card mustn't be undone).
   */
  const leaveFirstView = useCallback((): void => {
    pendingFit.cancel();
    identityRefit.current = null;
    setPartNotice(null);
  }, [pendingFit]);
  const focusNode = useFocusNode();
  const onFocusCard = useCallback(
    (uid: string): void => {
      onFocusItem(uid);
      // Tabbed to: keep the zoom and pan only when the card is off screen. (Focus moved by
      // `useFocusNode` comes with its own pan.)
      if (!focusingFromCode) focusNode(uid, false, true);
    },
    [focusNode, onFocusItem],
  );
  // Any pan to a card (navigation, Tab to an off-screen card) moves the view away from the part noticed.
  useEffect(() => {
    onCardPan = leaveFirstView;
    return (): void => {
      onCardPan = null;
    };
  }, [leaveFirstView]);
  // Another scope is loading: the notice is about the old one, and the new one gets a fresh first view.
  useEffect(() => {
    if (stale) leaveFirstView();
  }, [stale, leaveFirstView]);
  // Cards stay where the last finished layout put them until the next one is ready, so new data
  // never blanks the canvas while the layout worker runs.
  const [drawn, setDrawn] = useState<Drawn | null>(null);
  const fittedKey = useRef<string | null>(null);
  /** The last layout drew nothing (filters hid every card): the next one with cards is fitted. */
  const wasEmpty = useRef(false);
  // Cards slide to their new places when the sort changes (not on other re-layouts); the global
  // reduced-motion rule makes it instant. Each re-sort restarts the timer, so a quick second
  // change still slides for the full time.
  const [resorts, setResorts] = useState(0);
  const [resorting, setResorting] = useState(false);
  const resortPending = useRef(false);
  // Keyed on the sort setting, not the comparator, which is rebuilt whenever the data it reads
  // changes (status history arriving, a refresh): those re-layouts don't slide.
  const sortId = `${view.sort.key}:${String(view.sort.reversed)}`;
  const lastSortId = useRef(sortId);
  if (lastSortId.current !== sortId) {
    lastSortId.current = sortId;
    resortPending.current = true;
  }
  useEffect(() => {
    if (resorts === 0) return;
    const timer = setTimeout(() => {
      setResorting(false);
    }, RESORT_MS);
    return (): void => {
      clearTimeout(timer);
    };
  }, [resorts]);
  const fitKey = useRef("");
  fitKey.current = fitKeyOf(scopeKey, view.groupBy);
  // Read when a layout is fitted, not a reason to lay out again.
  const fitInsights = useRef(insights);
  fitInsights.current = insights;

  // Folded epics and parents swap in a collapsed graph; everything below draws whichever graph is shown.
  const collapsed = useMemo(
    () => collapseAll(loaded, insights, foldedEpics, foldedParents),
    [foldedEpics, foldedParents, loaded, insights],
  );
  /** Each loaded parent's sub-issues at any depth, for its fold control. */
  const subIssueCounts = useMemo(() => {
    const issues = loaded.nodes.filter((n) => !n.ghost);
    const children = childrenByParent(issues);
    return new Map([...children.keys()].map((uid) => [uid, descendantsOf(uid, children).length]));
  }, [loaded.nodes]);
  const setParentFolded = useCallback(
    (uid: string, folded: boolean): void => {
      const next = new Set(foldedParents);
      if (folded) next.add(uid);
      else next.delete(uid);
      if (next.size !== foldedParents.size) onFoldedParents(next);
    },
    [foldedParents, onFoldedParents],
  );
  const graph = collapsed?.graph ?? loaded;
  const laneOf = useMemo(() => lanesFor(view.groupBy, insights), [view.groupBy, insights]);

  const { nodes: vNodes, edges: vEdges } = useMemo(() => visibleSubgraph(graph, filters), [graph, filters]);
  // A folded epic's summary card sorts as its best ticket (it has no fields of its own).
  const layoutOrder = useMemo(
    () => (order && collapsed ? orderWithSummaries(order, new Map(loaded.nodes.map((n) => [n.uid, n]))) : order),
    [order, collapsed, loaded.nodes],
  );

  useEffect(() => {
    let cancelled = false;
    computeLayout(vNodes, vEdges, graph.brokenEdgeIds, laneOf, layoutOrder ?? undefined).then(
      (l) => {
        if (cancelled) return;
        setDrawn({ layout: l, nodes: vNodes, edges: vEdges });
        if (resortPending.current) {
          resortPending.current = false;
          setResorting(true);
          setResorts((n) => n + 1);
        }
        // Fit once per scope and grouping (see fitKeyOf), when there's something to fit, and again
        // when cards come back after filters hid them all. Never zoom past 100%: small graphs stay
        // card-sized. Too big to read whole, it fits a part worth reading first (see firstView).
        const nothingDrawn = l.positions.size === 0;
        /** Fits the first view of this layout; kept as the identity re-fit while identities are still unknown. */
        const fitThisLayout = (): void => {
          const duration = prefersReducedMotion() ? 0 : 250;
          const { width, height } = store.getState();
          const mine = fitInsights.current.mine.assigned;
          const view = firstView({
            bounds: rf.getNodesBounds(rf.getNodes()),
            boundsOf: (uids) => rf.getNodesBounds([...uids]),
            pane: { width, height },
            drawn: new Set(l.positions.keys()),
            edges: vEdges,
            mine,
            unblockers: fitInsights.current.unblockers,
            downstream: fitInsights.current.downstream,
            keyOf: (uid) => vNodes.find((n) => n.uid === uid)?.key ?? uid,
          });
          identityRefit.current = awaitsIdentities(view, mine) ? fitThisLayout : null;
          setPartNotice(view.kind === "all" ? null : view.notice);
          if (view.kind === "all") void rf.fitView({ padding: FIT_PADDING, maxZoom: 1, duration });
          else if (view.kind === "corner") void rf.setViewport(view.viewport, { duration });
          else {
            const nodes = view.uids.map((id) => ({ id }));
            void rf.fitView({ nodes, padding: FIT_PADDING, minZoom: MIN_READABLE_ZOOM, maxZoom: 1, duration });
          }
        };
        if (
          fitsLayout({
            nothingDrawn,
            keyChanged: fitKey.current !== fittedKey.current,
            wasEmpty: wasEmpty.current,
            fitWaiting: pendingFit.waiting(),
          })
        ) {
          fittedKey.current = fitKey.current;
          pendingFit.queue(fitThisLayout);
        } else if (identityRefit.current) {
          // Still waiting on identities: the re-fit follows the latest layout (an empty one is fitted
          // afresh when cards return). Until it runs, the cards moved and the notice no longer holds.
          identityRefit.current = nothingDrawn ? null : fitThisLayout;
          setPartNotice(null);
        } else {
          // Cards moved under a view that isn't re-fitted: the notice no longer describes it.
          leaveFirstView();
        }
        wasEmpty.current = nothingDrawn;
      },
      // A failed layout keeps the previous one on screen; there is no layout error UI, so log it.
      (e: unknown) => {
        if (!cancelled) console.error("Graph layout failed", e);
      },
    );
    return (): void => {
      cancelled = true;
    };
  }, [vNodes, vEdges, graph.brokenEdgeIds, laneOf, layoutOrder, rf, store, leaveFirstView, pendingFit]);

  // Identities load after the tickets: a first view picked without them is picked again, once.
  const assigned = insights.mine.assigned;
  useEffect(() => {
    if (!identityRefit.current || assigned.size === 0) return;
    // Read at the frame, not now: leaving the first view in between cancels it.
    requestAnimationFrame(() => identityRefit.current?.());
  }, [assigned]);

  // Highlights are computed on loaded issues; folded epics light up the summary each issue is shown as.
  const emphasized = useMemo(() => {
    const e = emphasis(view.highlight, insights, view.highlightScope);
    if (!e || !collapsed) return e;
    const nodes = new Set([...e.nodes].map((u) => collapsed.shownAs.get(u) ?? u));
    const edges = new Set(loaded.edges.filter((x) => e.edges.has(x.id)).flatMap((x) => shownEdgeId(x, collapsed.shownAs) ?? []));
    return { nodes, edges };
  }, [view.highlight, view.highlightScope, insights, collapsed, loaded.edges]);
  const chain = useMemo(() => (hovered ? blockingChain(graph, hovered) : null), [graph, hovered]);
  const byUid = useMemo(() => new Map(graph.nodes.map((n) => [n.uid, n])), [graph]);
  const cycleNodes = useMemo(() => new Set(graph.cycles.flat()), [graph]);
  // Folded epics hide cycles between their own tickets: the unfolded graph's cycles catch those.
  const loadedCycleNodes = useMemo(() => new Set(loaded.cycles.flat()), [loaded.cycles]);
  // In scope (not ghosts): only those have details worth showing from a lane name.
  const loadedUids = useMemo(() => new Set(loaded.nodes.filter((n) => !n.ghost).map((n) => n.uid)), [loaded.nodes]);
  const visibleByUid = useMemo(() => new Map(vNodes.map((n) => [n.uid, n])), [vNodes]);
  const visibleEdgeById = useMemo(() => new Map(vEdges.map((e) => [e.id, e])), [vEdges]);

  const flowNodes = useMemo<FlowNode[]>(() => {
    if (!drawn) return [];
    const { layout } = drawn;
    const toggleEpic = (epicUid: string) => (): void => {
      onToggleEpic(epicUid);
    };
    const selectEpic = (epicUid: string) => (): void => {
      onSelect(epicUid);
    };
    const foldOf = (n: GraphNode): IssueNodeData["fold"] => {
      const subIssues = n.rollup ? 0 : (subIssueCounts.get(n.uid) ?? 0);
      return subIssues > 0
        ? {
            subIssues,
            onFold: (): void => {
              setParentFolded(n.uid, true);
            },
          }
        : undefined;
    };
    const groups: SiteGroupNode[] = layout.groups.map((g) => ({
      id: g.id,
      type: "siteGroup",
      position: { x: g.x, y: g.y },
      data: {
        label: g.label,
        color: g.color,
        url: g.url,
        onOpen: openExternal,
        fold: g.epicUid ? { folded: foldedEpics.has(g.epicUid), onToggle: toggleEpic(g.epicUid) } : undefined,
        // Only an epic that's loaded has details to show; otherwise the name opens Jira.
        onSelect: g.epicUid && loadedUids.has(g.epicUid) ? selectEpic(g.epicUid) : undefined,
      },
      width: g.width,
      height: g.height,
      selectable: false,
      focusable: false,
      draggable: false,
      zIndex: -1,
    }));
    // One Tab stop for the whole graph (see tabStopOf); the first card is in reading order
    // (leftmost column, top). Arrow keys move on.
    const groupAt = new Map(layout.groups.map((g) => [g.id, g]));
    const at = (uid: string): { x: number; y: number } | undefined => {
      const p = layout.positions.get(uid);
      const g = p?.parent ? groupAt.get(p.parent) : undefined;
      return p && { x: p.x + (g?.x ?? 0), y: p.y + (g?.y ?? 0) };
    };
    const firstCard = drawn.nodes
      .flatMap((n) => {
        const p = at(n.uid);
        return p ? [{ uid: n.uid, ...p }] : [];
      })
      .reduce<{ uid: string; x: number; y: number } | null>((a, b) => (!a || b.x < a.x || (b.x === a.x && b.y < a.y) ? b : a), null);
    const tabStop = tabStopOf({ lastFocused, selected: selectedUid, has: (u) => layout.positions.has(u), first: firstCard?.uid });
    // Each card shows its latest data; cards the next layout drops stay until it's ready.
    const cards: IssueFlowNode[] = drawn.nodes.flatMap((laidOut) => {
      const n = visibleByUid.get(laidOut.uid) ?? laidOut;
      const pos = layout.positions.get(n.uid);
      if (!pos) return [];
      const isEmphasized = emphasized?.nodes.has(n.uid) ?? false;
      return [
        {
          id: n.uid,
          type: "issue",
          position: { x: pos.x, y: pos.y },
          width: CARD_WIDTH,
          height: CARD_HEIGHT,
          parentId: pos.parent,
          data: {
            node: n,
            openBlockers: insights.openBlockers.get(n.uid) ?? 0,
            aging: insights.aging.get(n.uid),
            change: insights.changed.get(n.uid)?.[0],
            showSite: showSiteBadges,
            dimmed: chain ? !chain.nodes.has(n.uid) : emphasized ? !isEmphasized : false,
            highlight: isEmphasized && view.highlight !== "none" ? view.highlight : null,
            selected: n.uid === selectedUid,
            onSelect,
            onOpen: openExternal,
            onHover: setHovered,
            onTraverse,
            preview: previewOf(linkPreview, n.uid),
            onExpand: n.rollup?.parent
              ? (): void => {
                  setParentFolded(n.uid, false);
                }
              : n.rollup
                ? toggleEpic(n.rollup.epicUid)
                : undefined,
            fold: foldOf(n),
            stale,
            tabbable: n.uid === tabStop,
            inCycle: isInCycle(n, cycleNodes, loadedCycleNodes),
            onFocusCard,
          },
          draggable: false,
          focusable: false, // the card itself is the tab stop
        },
      ];
    });
    return [...groups, ...cards];
  }, [
    drawn,
    visibleByUid,
    insights,
    showSiteBadges,
    chain,
    emphasized,
    view.highlight,
    foldedEpics,
    onToggleEpic,
    subIssueCounts,
    setParentFolded,
    selectedUid,
    onSelect,
    onTraverse,
    linkPreview,
    stale,
    lastFocused,
    onFocusCard,
    cycleNodes,
    loadedCycleNodes,
    loadedUids,
  ]);

  const flowEdges = useMemo<LinkFlowEdge[]>(() => {
    return (drawn?.edges ?? []).map((laidOut) => {
      const e = visibleEdgeById.get(laidOut.id) ?? laidOut;
      const inCycle = graph.cycleEdgeIds.has(e.id);
      const isCritical = view.highlight === "critical" && (emphasized?.edges.has(e.id) ?? false);
      return {
        id: e.id,
        source: e.source,
        target: e.target,
        type: "link",
        focusable: false,
        selectable: false,
        markerEnd: e.kind === "blocks" ? markerId(inCycle ? "cycle" : isCritical ? "critical" : "edge") : undefined,
        zIndex: inCycle || isCritical ? 1 : 0,
        data: {
          edge: e,
          inCycle,
          sourceDone: e.aggregate ? e.aggregate.open === 0 : byUid.get(e.source)?.statusCategory === "done",
          // A highlight never fades a cycle: it's the one warning that stays in view.
          dimmed: chain ? !chain.edges.has(e.id) : emphasized ? !isCritical && !inCycle : false,
          critical: isCritical,
          back: graph.brokenEdgeIds.has(e.id),
        },
      };
    });
  }, [drawn, visibleEdgeById, graph.cycleEdgeIds, graph.brokenEdgeIds, byUid, chain, emphasized, view.highlight]);

  // Exports render React Flow's viewport (cards, lanes, edges; not the minimap or controls) framed to
  // the whole graph at real size, whatever the current pan and zoom.
  const graphBounds = (): Rect => getNodesBounds(rf.getNodes());
  const exportGraph = captureElement(
    () => document.querySelector<HTMLElement>(".canvas .react-flow__viewport"),
    () => {
      const b = graphBounds();
      const width = Math.ceil(b.width + 2 * EXPORT_PADDING);
      const height = Math.ceil(b.height + 2 * EXPORT_PADDING);
      const transform = `translate(${EXPORT_PADDING - b.x}px, ${EXPORT_PADDING - b.y}px) scale(1)`;
      return { width, height, style: { width: `${width}px`, height: `${height}px`, transform } };
    },
    async () => {
      // The capture copies the live page, so the page is adjusted for the moment it takes.
      // 1. Zoomed out, cards render their compact form (different markup). Show them at real size,
      //    which is how the export frames them, and restore the user's pan and zoom afterwards.
      const before = rf.getViewport();
      if (before.zoom < COMPACT_BELOW_ZOOM) {
        await rf.setViewport({ ...before, zoom: 1 });
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }
      const viewport = document.querySelector(".canvas .react-flow__viewport");
      // 2. Edges reference the shared arrowhead <defs> outside the viewport: carry a copy into it.
      const defs = document.querySelector(".arrow-defs")?.cloneNode(true);
      if (defs && viewport) viewport.appendChild(defs);
      // 3. Edge layers are 0×0 SVGs that rely on overflow; give them the graph's size so nothing clips.
      const b = graphBounds();
      const edgeLayers = viewport ? [...viewport.querySelectorAll<SVGSVGElement>(".react-flow__edges svg")] : [];
      const previous = edgeLayers.map((svg) => svg.getAttribute("style"));
      for (const svg of edgeLayers) {
        svg.style.width = `${Math.ceil(b.x + b.width + EXPORT_PADDING)}px`;
        svg.style.height = `${Math.ceil(b.y + b.height + EXPORT_PADDING)}px`;
        svg.style.overflow = "visible";
      }
      return (): void => {
        if (defs instanceof Element) defs.remove();
        edgeLayers.forEach((svg, i) => {
          const style = previous[i];
          if (style === null) svg.removeAttribute("style");
          else svg.setAttribute("style", style);
        });
        if (before.zoom < COMPACT_BELOW_ZOOM) void rf.setViewport(before);
      };
    },
  );

  return (
    <>
      <ArrowMarkers />
      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        className={resorting ? "resorting" : undefined}
        nodesConnectable={false}
        nodesDraggable={false}
        elementsSelectable={false}
        nodesFocusable={false}
        edgesFocusable={false}
        minZoom={0.1}
        maxZoom={2}
        // The previous scope's graph, while another loads: a picture, not something to work with.
        panOnDrag={!stale}
        zoomOnScroll={!stale}
        zoomOnPinch={!stale}
        zoomOnDoubleClick={!stale}
        // Panned or zoomed by the user (programmatic moves have no event; Controls and navigation clear it themselves).
        onMoveStart={(event) => {
          if (event) leaveFirstView();
        }}
      >
        <Background gap={24} size={1} />
        <Panel position="top-center">
          {/* Always mounted, even while another scope loads, so screen readers announce each notice as it appears. */}
          <p className="part-notice" role="status">
            {!stale && partNotice}
            {!stale && partNotice && (
              <>
                {" · "}
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => {
                    leaveFirstView();
                    void rf.fitView({ padding: FIT_PADDING, maxZoom: 1, duration: prefersReducedMotion() ? 0 : 250 });
                    // The button is gone: carry on from the graph, without a pan to the card fighting the fit.
                    focusingFromCode = true;
                    viewTabStop()?.focus();
                    focusingFromCode = false;
                  }}
                >
                  Show all
                </button>
              </>
            )}
          </p>
        </Panel>
        {!stale && (
          <>
            <Panel position="top-right">
              <ExportMenu name="graph" capture={exportGraph} />
            </Panel>
            <Panel position="top-left">
              <SortChip sort={view.sort} onClear={onClearSort} />
            </Panel>
            <Controls
              showInteractive={false}
              position="bottom-left"
              onZoomIn={leaveFirstView}
              onZoomOut={leaveFirstView}
              onFitView={leaveFirstView}
            />
            {/* MiniMap pans and zooms through React Flow's API, so onMoveStart sees no event: catch the
                user's press or scroll here (capture phase, as d3-zoom stops them from bubbling). */}
            <div style={{ display: "contents" }} onPointerDownCapture={leaveFirstView} onWheelCapture={leaveFirstView}>
              <MiniMap<FlowNode>
                pannable
                style={{ width: 170, height: 110 }}
                zoomable
                ariaLabel="Minimap, tinted by site"
                nodeColor={(n) => (n.type === "issue" ? (n.data.node.siteColor ?? "#9ca3af") : "transparent")}
                nodeStrokeColor={(n) => (n.type === "siteGroup" ? (n.data.color ?? "#9ca3af") : "transparent")}
              />
            </div>
          </>
        )}
      </ReactFlow>
    </>
  );
}

/** Centers the viewport on a card and focuses it (used by the Warnings panel). */
/** Set while `useFocusNode` focuses a card itself (focus events fire synchronously inside `focus()`). */
let focusingFromCode = false;

/** Called whenever `useFocusNode` pans to a card, whoever asked (the mounted Canvas listens). */
let onCardPan: (() => void) | null = null;

export function useFocusNode(): (uid: string, moveFocus?: boolean, keepZoom?: boolean) => boolean {
  const rf = useReactFlow();
  /**
   * Centres the node at a readable zoom (and focuses it unless `moveFocus` is false). With
   * `keepZoom` (following links), it keeps the zoom and only pans when the card is off screen.
   * Returns false when the node isn't rendered yet.
   */
  return useCallback(
    (uid: string, moveFocus = true, keepZoom = false): boolean => {
      const n = rf.getInternalNode(uid);
      if (!n) return false;
      const { x, y } = n.internals.positionAbsolute;
      const width = n.measured.width ?? CARD_WIDTH;
      const height = n.measured.height ?? CARD_HEIGHT;
      const card = document.querySelector<HTMLElement>(`[data-uid="${CSS.escape(uid)}"]`)?.getBoundingClientRect();
      const pane = document.querySelector(".canvas .react-flow")?.getBoundingClientRect();
      // The details drawer covers the pane's right edge: a card under it isn't on screen.
      const drawer = document.querySelector(".issue-detail")?.getBoundingClientRect();
      const right = pane && drawer ? Math.min(pane.right, drawer.left) : pane?.right;
      const onScreen =
        card &&
        pane &&
        right !== undefined &&
        card.left >= pane.left &&
        card.right <= right &&
        card.top >= pane.top &&
        card.bottom <= pane.bottom;
      // Centred in what the drawer leaves visible, not under it.
      const zoom = keepZoom ? rf.getZoom() : 1.1;
      const shift = pane && right !== undefined ? visibleCentreShift(pane.right, right, zoom, pane.left, width * zoom) : 0;
      if (!keepZoom || !onScreen) {
        void rf.setCenter(x + width / 2 + shift, y + height / 2, { zoom, duration: keepZoom ? 200 : 300 });
        onCardPan?.();
      }
      if (moveFocus) {
        // The view is already moving to it: its onFocus mustn't start a second pan.
        focusingFromCode = true;
        document.querySelector<HTMLElement>(`[data-uid="${CSS.escape(uid)}"]`)?.focus({ preventScroll: true });
        focusingFromCode = false;
      }
      return true;
    },
    [rf],
  );
}
