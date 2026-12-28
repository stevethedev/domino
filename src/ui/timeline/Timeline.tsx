import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { prefersReducedMotion } from "../../lib/motion";
import { blockingChain } from "../../graph/analysis";
import { emphasis, type Insights } from "../../graph/insights";
import { releaseStatuses } from "../../graph/releases";
import type { CardOrder } from "../../graph/layout";
import { addDays, maxDay, type Day, type TimelineEntry } from "../../graph/schedule";
import type { Graph } from "../../graph/types";
import { previewOf, type LinkPreview, type Move } from "../../graph/traverse";
import { visibleSubgraph } from "../../graph/visible";
import type { EstimateSettings } from "../../state/estimateSettings";
import { useForecast } from "../../state/useForecast";
import type { HistoryState } from "../../state/useStatusHistory";
import { getOrThrow } from "../../lib/guards";
import { lanesFor, type Filters, type ViewOptions } from "../Canvas";
import { InfoTip } from "../InfoTip";
import { NumberField } from "../NumberField";
import { SortChip } from "../SortChip";
import { tabStopOf, useRovingStop } from "../useRovingStop";
import { flagWidth, releaseX, TimeAxis, TimeGrid, type ReleaseMarker } from "./TimeAxis";
import { arrowAnchors, isViolated, TimelineArrows, type ArrowModel } from "./TimelineArrows";
import {
  dayRange,
  drawnBar,
  FOLD_MS,
  entryEnd,
  isEpicNode,
  isLate,
  LABEL_WIDTH,
  LANE_HEIGHT,
  foldedSpans,
  foldStop,
  type FoldEnd,
  laneStop,
  layoutRows,
  navOrder,
  roveKey,
  mergeFoldedArrows,
  ROW_HEIGHT,
  dayAt,
  roomAfter,
  scrollLeftFor,
  unobscuredWidth,
  BADGE_ROOM,
  rowsMoved,
  type Scale,
  type TimelineRowModel,
  PX_PER_DAY,
  SCALES,
  stackFlags,
  summarizeEpics,
  xOf,
} from "./timelineLayout";
import { captureElement } from "../capture";
import { fmtDay } from "../format";
import { ExportMenu } from "../ExportMenu";
import { focusTimelineItem } from "./focusItem";
import { TimelineLane, type RoveEvent } from "./TimelineLane";
import { TimelineRow } from "./TimelineRow";

/** The chart's scroll box width the details drawer leaves visible, for placing Today and the centre. */
function visibleWidth(el: HTMLElement): number {
  const box = el.getBoundingClientRect();
  const drawer = document.querySelector(".issue-detail")?.getBoundingClientRect();
  return unobscuredWidth(box.left, box.left + el.clientWidth, drawer?.left);
}

export function Timeline({
  graph,
  insights,
  filters,
  view,
  history,
  settings,
  onSettings,
  onOpen,
  collapsedLanes,
  onCollapsedLanes,
  collapsedParents,
  onCollapsedParents,
  selectedUid,
  onSelect,
  onTraverse,
  linkPreview,
  stale,
  order,
  onClearSort,
  scopeKey,
}: {
  graph: Graph;
  insights: Insights;
  filters: Filters;
  view: ViewOptions;
  history: HistoryState;
  settings: EstimateSettings;
  onSettings: (s: EstimateSettings) => void;
  onOpen: (url: string) => void;
  /** Lane ids folded to their header (per viewer; ids are unique across grouping modes). */
  collapsedLanes: ReadonlySet<string>;
  onCollapsedLanes: (next: ReadonlySet<string>) => void;
  /** Parents whose sub-issues are folded into their row (shared with the Graph's folded cards). */
  collapsedParents: ReadonlySet<string>;
  onCollapsedParents: (next: ReadonlySet<string>) => void;
  /** The issue open in the details panel, if any. */
  selectedUid: string | null;
  onSelect: (uid: string) => void;
  onTraverse: (uid: string, move: Move) => boolean;
  /** Where the focused row's ← and → would go. */
  linkPreview: LinkPreview;
  /** Another scope is loading: these rows are the previous scope's, out of reach. */
  stale: boolean;
  /** The user's sort (see `ticketComparator`); null keeps rows by start date. */
  order: CardOrder | null;
  /** Back to the natural order (the sort chip's ✕). */
  onClearSort: () => void;
  /** The scope shown: a new one scrolls the chart to today. */
  scopeKey: string | null;
}): ReactElement {
  const [hovered, setHovered] = useState<string | null>(null);
  const setSettings = (patch: Partial<EstimateSettings>): void => {
    onSettings({ ...settings, ...patch });
  };

  const { today, opts, timeline } = useForecast(graph, history, settings);
  const epics = useMemo(() => summarizeEpics(graph.nodes, timeline), [graph.nodes, timeline]);
  const releases = useMemo(() => releaseStatuses(graph, timeline), [graph, timeline]);
  /** Release names each issue is forecast to miss. */
  const missedReleases = useMemo(() => {
    const out = new Map<string, string[]>();
    for (const s of releases) for (const uid of s.atRisk) out.set(uid, [...(out.get(uid) ?? []), s.release.name]);
    return out;
  }, [releases]);
  // Epics are placed by their children's envelope, so rows and the date range follow the real work.
  const placed = useMemo(() => {
    const out = new Map<string, TimelineEntry>(timeline);
    for (const [uid, s] of epics) {
      const own = timeline.get(uid);
      if (own) out.set(uid, { ...own, projected: s.projected }); // an epic outside the graph has no row to place
    }
    return out;
  }, [timeline, epics]);

  const { nodes, edges } = useMemo(() => visibleSubgraph(graph, filters), [graph, filters]);
  const { items, height, all } = useMemo(
    () => layoutRows(nodes, placed, lanesFor(view.groupBy, insights), collapsedLanes, order ?? undefined, collapsedParents),
    [nodes, placed, view.groupBy, insights, collapsedLanes, order, collapsedParents],
  );
  const parentSpans = useMemo(() => foldedSpans(items), [items]);
  const lanes = items.filter((i) => i.kind === "lane");
  // One Tab stop for the whole timeline (see tabStopOf): ↑ ↓ Home End PgUp PgDn move it through
  // the lane headers and rows in screen order (navOrder).
  const stops = useMemo(() => navOrder(items), [items]);
  const stopYs = useMemo(() => {
    const y = new Map(items.map((i) => [i.kind === "lane" ? laneStop(i.lane.id) : i.node.uid, i.y]));
    return stops.map((id) => getOrThrow(y, id));
  }, [items, stops]);
  const { lastFocused, onFocusItem } = useRovingStop(scopeKey);
  const tabStop = tabStopOf({ lastFocused, selected: selectedUid, has: (id) => stops.includes(id), first: stops[0] });
  const latestStops = useRef({ ids: stops, ys: stopYs });
  latestStops.current = { ids: stops, ys: stopYs };
  const onRove = useCallback((id: string, e: RoveEvent): boolean => {
    const { ids, ys } = latestStops.current;
    const index = ids.indexOf(id);
    // A screen is what shows below the sticky axis.
    const view = scrollRef.current;
    const screen = (view?.clientHeight ?? 0) - (view?.querySelector<HTMLElement>(".tl-axis")?.offsetHeight ?? 0);
    const next = index === -1 ? null : roveKey({ ...e, index, ys, screen });
    if (next === null) return false;
    const target = ids[next];
    // Scrolled to where it ends up, even mid-fold (see focusTimelineItem).
    if (target !== id) focusTimelineItem(target, ys[next]);
    return true;
  }, []);
  // A focused row folded away (Collapse all, say) hands focus to the parent row it folded into, or
  // its lane's header, not the page.
  useEffect(() => {
    const uid = document.activeElement?.getAttribute("data-tl-uid");
    if (!uid || stops.includes(uid)) return;
    // To where that ends up: several lanes may be sliding at once (Collapse all).
    const stop = foldStop(items, uid);
    if (stop) focusTimelineItem(stop.id, stop.y);
  }, [items, stops]);
  // Rows slide whenever they move (lane folds, sort changes, refreshed data), but arrows jump to
  // their final positions: hide the arrows until the rows land. A layout effect, so arrows never
  // paint early.
  const [settling, setSettling] = useState(false);
  // Bumped on every move; the timer below restarts with it. Kept out of the detecting effect,
  // which also re-runs for rebuilt-but-unmoved rows and would cancel a pending timer.
  const [moves, setMoves] = useState(0);
  const rowPositions = useMemo(() => new Map(items.flatMap((i) => (i.kind === "row" ? [[i.node.uid, i.y] as const] : []))), [items]);
  const prevPositions = useRef(rowPositions);
  useLayoutEffect(() => {
    const moved = rowsMoved(prevPositions.current, rowPositions);
    prevPositions.current = rowPositions;
    if (!moved || prefersReducedMotion()) return;
    setSettling(true);
    setMoves((n) => n + 1);
  }, [rowPositions]);
  useEffect(() => {
    if (moves === 0) return;
    const timer = setTimeout(() => {
      setSettling(false);
    }, FOLD_MS);
    return (): void => {
      clearTimeout(timer);
    };
  }, [moves]);
  const setParentExpanded = useCallback(
    (uid: string, expanded: boolean): void => {
      const next = new Set(collapsedParents);
      if (expanded) next.delete(uid);
      else next.add(uid);
      if (next.size !== collapsedParents.size) onCollapsedParents(next);
    },
    [collapsedParents, onCollapsedParents],
  );
  const toggleLane = (id: string): void => {
    const next = new Set(collapsedLanes);
    if (!next.delete(id)) next.add(id);
    onCollapsedLanes(next);
  };
  const allCollapsed = lanes.length > 0 && lanes.every((l) => l.collapsed);
  const setAllCollapsed = (collapse: boolean): void => {
    const next = new Set(collapsedLanes);
    for (const l of lanes) {
      if (collapse) next.add(l.lane.id);
      else next.delete(l.lane.id);
    }
    onCollapsedLanes(next);
  };
  // The date range covers every row, collapsed or not, so folding a lane never shifts the chart.
  const range = useMemo(() => {
    if (!all.length) return null;
    // Ghost rows draw nothing, so their computed (invented) dates don't widen the chart.
    const dated = all.filter((r) => !r.node.ghost);
    return dayRange(
      dated.map((r) => r.entry),
      [
        today,
        opts.planStart,
        ...dated.flatMap((r) => (r.node.dates?.due ? [r.node.dates.due] : [])),
        // Upcoming releases stretch the chart so their markers show; past ones only if already in range.
        ...releases.flatMap((s) => (s.release.date && !s.release.released ? [s.release.date] : [])),
      ],
    );
  }, [all, today, opts.planStart, releases]);
  const multiSite = new Set(graph.nodes.map((n) => n.siteId)).size > 1;
  const releaseMarkers = useMemo((): ReleaseMarker[] => {
    if (!range) return [];
    const siteLabel = (siteId: string): string => graph.nodes.find((n) => n.siteId === siteId)?.siteLabel ?? siteId;
    const markers = releases.flatMap((s) => {
      const { uid, name, date, released, siteId } = s.release;
      if (!date || date < range.start || date > range.end) return [];
      const where = multiSite ? ` (${siteLabel(siteId)})` : "";
      const state = released
        ? "released"
        : `${s.open.length} open${s.atRisk.length ? `, ${s.atRisk.length} forecast to finish after it` : ", on track"}`;
      const label = `${name}${s.atRisk.length ? ` · ${s.atRisk.length} at risk` : ""}`;
      return [{ uid, label, date, released, atRisk: s.atRisk.length, title: `${name}${where}: ${fmtDay(date)}, ${state}` }];
    });
    // Flags close together stack onto extra header lines instead of covering each other.
    const lines = stackFlags(
      markers.map((m) => ({ id: m.uid, right: releaseX(range.start, m.date, settings.scale), width: flagWidth(m.label) })),
    );
    return markers.map((m) => ({ ...m, line: lines.get(m.uid) ?? 0 }));
  }, [releases, range, graph.nodes, multiSite, settings.scale]);
  const releaseLines = releaseMarkers.length ? Math.max(...releaseMarkers.map((m) => m.line)) + 1 : 0;

  const chain = useMemo(() => (hovered ? blockingChain(graph, hovered) : null), [graph, hovered]);
  const emphasized = useMemo(
    () => emphasis(view.highlight, insights, view.highlightScope),
    [view.highlight, view.highlightScope, insights],
  );
  const criticalEdges = view.highlight === "critical" ? (emphasized?.edges ?? new Set<string>()) : new Set<string>();

  // A folded issue's arrows attach to its lane's header line (folded rows sit at the lane's y), so
  // links into and out of a folded lane stay drawn. Arrows within one folded lane are dropped.
  const anchored = items.filter((i): i is TimelineRowModel => i.kind === "row");
  // Rows in a folded lane sit on its header's line; rows folded into a parent sit on the parent's row.
  const rowY = new Map(
    anchored.map((r) => [r.node.uid, r.folded && r.foldedInto === undefined ? r.y + (LANE_HEIGHT - ROW_HEIGHT) / 2 : r.y]),
  );
  const rowByUid = new Map(anchored.map((r) => [r.node.uid, r]));
  const laneOfRow = new Map<string, string>();
  let laneId = "";
  for (const i of items) {
    if (i.kind === "lane") laneId = i.lane.id;
    else laneOfRow.set(i.node.uid, laneId);
  }
  const drawn = (r: TimelineRowModel): ReturnType<typeof drawnBar> =>
    drawnBar(r.node, getOrThrow(timeline, r.node.uid), epics.get(r.node.uid));
  const allArrows: ArrowModel[] = edges
    .filter((e) => e.kind === "blocks" && !graph.brokenEdgeIds.has(e.id))
    .flatMap((e) => {
      const [source, target] = [rowByUid.get(e.source), rowByUid.get(e.target)];
      if (!source || !target) return [];
      const [from, to] = [drawn(source), drawn(target)];
      if (from.positionless && to.positionless) return []; // nothing real to connect
      const ghostEnd = from.positionless ? "blocker" : to.positionless ? "blocked" : null;
      return [
        {
          edge: e,
          ...arrowAnchors(from.entry, to.entry, ghostEnd),
          violated: isViolated(getOrThrow(timeline, e.source), getOrThrow(timeline, e.target)),
          inCycle: graph.cycleEdgeIds.has(e.id),
          critical: criticalEdges.has(e.id),
          // As in the graph, a highlight never fades a cycle.
          dimmed: chain ? !chain.edges.has(e.id) : emphasized ? !criticalEdges.has(e.id) && !graph.cycleEdgeIds.has(e.id) : false,
        },
      ];
    });
  // Folded rows share their lane's line or their parent's row: arrows that now share both ends draw
  // once, and those inside one fold not at all.
  const foldedEnds = new Map(
    anchored.flatMap((i): [string, FoldEnd][] =>
      !i.folded ? [] : [[i.node.uid, i.foldedInto === undefined ? { lane: laneOfRow.get(i.node.uid) ?? "" } : { row: i.foldedInto }]],
    ),
  );
  const arrows = mergeFoldedArrows(allArrows, foldedEnds);

  const late = all.filter(isLate).length;
  // A new scope opens on today (a quarter of the way in), not on its oldest work; a new scale
  // keeps the date that was in the middle. Layout effects, so the first paint is already there.
  const scrollRef = useRef<HTMLDivElement>(null);
  const fieldIds = useId();
  const field = (name: string): { input: string; tip: string } => ({ input: `${fieldIds}${name}`, tip: `${fieldIds}${name}-tip` });
  const [planStartField, perPointField, unpointedField] = [field("start"), field("per-point"), field("unpointed")];
  const scrolledFor = useRef<string | null | undefined>(undefined);
  /** The scroll box's width, kept current on resize (the room after today depends on it). */
  const [viewportWidth, setViewportWidth] = useState(0);
  const hasRange = range !== null;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = (): void => {
      setViewportWidth(el.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return (): void => {
      observer.disconnect();
    };
  }, [hasRange]);
  /** The date to keep in the middle, and the scale it's for (set as the scale changes). */
  const keepCentred = useRef<{ day: Day; scale: Scale } | null>(null);
  /** The range start the current scroll position was measured from. */
  const scrolledFrom = useRef<Day | null>(null);
  /** Where the chart's left edge is, exactly (scrollLeft from that range start, at that scale), kept as the user scrolls. */
  const leftEdge = useRef<{ start: Day; px: number; scale: Scale } | null>(null);
  /** The date last kept in the middle by a scale change, which needs room after it like today does. */
  const [centreDay, setCentreDay] = useState<Day | null>(null);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !range || viewportWidth === 0) return; // measured first, so the room after today is there
    const keep = keepCentred.current;
    keepCentred.current = null;
    if (scrolledFor.current !== scopeKey) {
      scrolledFor.current = scopeKey;
      setCentreDay(null); // a new scope: no room kept for the last one's centre
      leftEdge.current = { start: range.start, px: 0, scale: settings.scale }; // nor its left edge (set below)
      el.scrollLeft = scrollLeftFor(range.start, today, settings.scale, visibleWidth(el), 0.25);
      leftEdge.current = { start: range.start, px: el.scrollLeft, scale: settings.scale };
    } else if (keep?.scale === settings.scale) {
      el.scrollLeft = scrollLeftFor(range.start, keep.day, settings.scale, visibleWidth(el), 0.5);
    } else if (scrolledFrom.current && scrolledFrom.current !== range.start && leftEdge.current?.scale === settings.scale) {
      // The range grew or shrank at its start (status history arriving, a refresh): put the left
      // edge back on the same moment, from where it sits in the new range (absolute, so a scroll
      // the browser clamped as the chart resized isn't shifted again).
      const edge = leftEdge.current;
      el.scrollLeft = Math.max(0, xOf(range.start, edge.start, settings.scale) + edge.px);
    }
    scrolledFrom.current = range.start;
  }, [range, scopeKey, today, settings.scale, viewportWidth]);

  const chartWidth = range ? xOf(range.start, range.end, settings.scale) + PX_PER_DAY[settings.scale] : 0;
  // Where the last bar or due ◆ ends, so the badge after it has room (BADGE_ROOM) before the edge.
  const lastBarX = range
    ? Math.max(
        0,
        ...all
          .filter((r) => !r.node.ghost)
          .map((r) => {
            const due = r.node.dates?.due;
            return xOf(range.start, due ? maxDay(entryEnd(r.entry), addDays(due, 1)) : entryEnd(r.entry), settings.scale);
          }),
      )
    : 0;

  // Exports render the whole chart (labels, axis, bars, arrows) at full size, including what's
  // scrolled out of view.
  const exportTimeline = captureElement(
    () => document.querySelector<HTMLElement>(".timeline .tl-inner"),
    (inner) => ({ width: inner.scrollWidth, height: inner.scrollHeight }),
  );

  return (
    <div className="timeline">
      <div className="tl-toolbar" role="toolbar" aria-label="Timeline settings" data-tip-bounds>
        <fieldset className="segmented">
          <legend className="sr-only">Scale</legend>
          {SCALES.map((s) => (
            <label key={s} className={settings.scale === s ? "active" : ""}>
              <input
                type="radio"
                name="tl-scale"
                value={s}
                checked={settings.scale === s}
                onChange={() => {
                  // Keep the date in the middle of the chart in the middle at the new scale.
                  const el = scrollRef.current;
                  if (el && range) {
                    const day = dayAt(range.start, el.scrollLeft, settings.scale, visibleWidth(el), 0.5);
                    keepCentred.current = { day, scale: s };
                    setCentreDay(day); // room after it, so the browser doesn't clamp the new position
                  }
                  setSettings({ scale: s });
                }}
              />
              {s[0].toUpperCase() + s.slice(1)}
            </label>
          ))}
        </fieldset>
        <button
          type="button"
          disabled={!range}
          onClick={() => {
            const el = scrollRef.current;
            if (!el || !range) return;
            el.scrollTo({
              left: scrollLeftFor(range.start, today, settings.scale, visibleWidth(el), 0.25),
              behavior: prefersReducedMotion() ? "auto" : "smooth",
            });
          }}
          title="Scroll to today"
        >
          Today
        </button>
        <div className="field">
          <label className="field-label" htmlFor={planStartField.input}>
            Unstarted from
          </label>
          <InfoTip id={planStartField.tip} label="Unstarted from">
            Unstarted work is projected to begin no earlier than this day.
          </InfoTip>
          <input
            id={planStartField.input}
            type="date"
            value={opts.planStart}
            aria-describedby={planStartField.tip}
            onChange={(e) => {
              setSettings({ planStart: e.target.value || null });
            }}
          />
        </div>
        {settings.planStart && (
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              setSettings({ planStart: null });
            }}
          >
            Reset to today
          </button>
        )}
        <div className="field">
          <label className="field-label" htmlFor={perPointField.input}>
            Days / point
          </label>
          <InfoTip id={perPointField.tip} label="Days / point">
            How long a story point takes, in working days. Sets each ticket&apos;s estimate (dashed) and forecast length, and so what counts
            as over estimate. Rounded up to whole days.
          </InfoTip>
          <NumberField
            id={perPointField.input}
            aria-describedby={perPointField.tip}
            min={0.25}
            step={0.25}
            value={settings.daysPerPoint}
            onCommit={(daysPerPoint) => {
              setSettings({ daysPerPoint });
            }}
          />
        </div>
        <div className="field">
          <label className="field-label" htmlFor={unpointedField.input}>
            Unpointed
          </label>
          <InfoTip id={unpointedField.tip} label="Unpointed">
            Working days assumed for a ticket with no story points.
          </InfoTip>
          <NumberField
            id={unpointedField.input}
            aria-describedby={unpointedField.tip}
            min={1}
            step={1}
            integer
            value={settings.defaultDays}
            onCommit={(defaultDays) => {
              setSettings({ defaultDays });
            }}
          />
          <span className="muted small">days</span>
        </div>
        <ul className="tl-legend" aria-label="Legend (the sidebar's Legend has every mark)">
          <li>
            <span className="tl-key tl-projected" aria-hidden="true" /> Estimate
          </li>
          <li>
            <span className="tl-key tl-actual" aria-hidden="true" /> Actual
          </li>
          <li>
            <span className="tl-key tl-forecast" aria-hidden="true" /> Forecast
          </li>
          <li>
            <span className="tl-due" aria-hidden="true">
              ◆
            </span>{" "}
            Due
          </li>
        </ul>
        {lanes.length > 1 && (
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              setAllCollapsed(!allCollapsed);
            }}
          >
            {allCollapsed ? "Expand all" : "Collapse all"}
          </button>
        )}
        {range && <ExportMenu name="timeline" capture={exportTimeline} />}
        <SortChip sort={view.sort} onClear={onClearSort} />
        <span className="status-text" aria-live="polite">
          {history.status === "loading" ? "Loading status history…" : `${late} over estimate`}
        </span>
      </div>
      {history.status === "done" && history.errors.length > 0 && (
        <div className="banner error" role="alert">
          {history.errors.map((e) => `${e.siteId}: ${e.message}`).join(" · ")}. Actual dates are missing for those tickets.
        </div>
      )}

      {
        range ? (
          <div
            className="tl-scroll"
            ref={scrollRef}
            // The axis's height (its release lines), which the scroll padding keeps clear too.
            style={{ "--release-lines": releaseLines }}
            onScroll={(e) => {
              leftEdge.current = { start: range.start, px: e.currentTarget.scrollLeft, scale: settings.scale };
            }}
          >
            <div
              className="tl-inner"
              // Room for the last badge, and after today for Today to scroll a quarter of the way in.
              style={{
                width:
                  LABEL_WIDTH +
                  Math.max(
                    chartWidth,
                    lastBarX + BADGE_ROOM,
                    roomAfter(xOf(range.start, today, settings.scale), viewportWidth, 0.25),
                    centreDay ? roomAfter(xOf(range.start, centreDay, settings.scale), viewportWidth, 0.5) : 0,
                  ),
              }}
            >
              <div className={`tl-axis${releaseLines ? " with-releases" : ""}`}>
                <div className="tl-corner">Ticket</div>
                <TimeAxis range={range} scale={settings.scale} today={today} releases={releaseMarkers} />
              </div>
              <div className={`tl-body${settling ? " settling" : ""}`} style={{ height }}>
                <div className="tl-chart" style={{ left: LABEL_WIDTH }}>
                  <TimeGrid range={range} scale={settings.scale} today={today} height={height} releases={releaseMarkers} />
                  <TimelineArrows
                    arrows={arrows}
                    rowY={rowY}
                    rangeStart={range.start}
                    scale={settings.scale}
                    width={chartWidth + 200}
                    height={height}
                  />
                </div>
                {items.map((item) =>
                  item.kind === "lane" ? (
                    <TimelineLane
                      key={item.lane.id}
                      item={item}
                      onToggle={() => {
                        toggleLane(item.lane.id);
                      }}
                      onOpen={onOpen}
                      onRove={onRove}
                      onFocusItem={onFocusItem}
                      tabbable={laneStop(item.lane.id) === tabStop}
                      rangeStart={range.start}
                      scale={settings.scale}
                    />
                  ) : (
                    <TimelineRow
                      key={item.node.uid}
                      row={item}
                      epic={isEpicNode(item.node) ? (epics.get(item.node.uid) ?? "empty") : undefined}
                      foldedSpan={parentSpans.get(item.node.uid)}
                      onExpand={setParentExpanded}
                      rangeStart={range.start}
                      scale={settings.scale}
                      today={today}
                      flags={{
                        dimmed: chain ? !chain.nodes.has(item.node.uid) : emphasized ? !emphasized.nodes.has(item.node.uid) : false,
                        critical: view.highlight === "critical" && (emphasized?.nodes.has(item.node.uid) ?? false),
                        ready: view.highlight === "ready" && (emphasized?.nodes.has(item.node.uid) ?? false),
                        aging: insights.aging.get(item.node.uid),
                        change: insights.changed.get(item.node.uid)?.[0],
                        preview: previewOf(linkPreview, item.node.uid),
                        missedReleases: missedReleases.get(item.node.uid),
                        stale,
                      }}
                      selected={item.node.uid === selectedUid}
                      onSelect={onSelect}
                      onOpen={onOpen}
                      onHover={setHovered}
                      onTraverse={onTraverse}
                      onRove={onRove}
                      onFocusItem={onFocusItem}
                      tabbable={item.node.uid === tabStop}
                    />
                  ),
                )}
              </div>
            </div>
          </div>
        ) : null /* the app's canvas message says why it's empty */
      }
    </div>
  );
}
