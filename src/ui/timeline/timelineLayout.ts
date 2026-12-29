import type { CardOrder, Lane, LaneFn } from "../../graph/layout";
import { acyclicParents } from "../../graph/hierarchy";
import { addDays, daysBetween, entryEnd, maxDay, minDay, type Day, type Span, type TimelineEntry } from "../../graph/schedule";
import { naturalCompare } from "../../graph/sort";
import { fmtDay } from "../format";
import type { GraphEdge, GraphNode } from "../../graph/types";
import { getOrThrow, isOneOf } from "../../lib/guards";

export type Scale = "day" | "week" | "month";
export const SCALES: readonly Scale[] = ["day", "week", "month"];
export const isScale = isOneOf(SCALES);

export const PX_PER_DAY: Record<Scale, number> = { day: 28, week: 11, month: 4 };
export const LABEL_WIDTH = 320;
/** Room after a bar for its variance badge ("+12d over estimate"). */
export const BADGE_ROOM = 160;
export const ROW_HEIGHT = 40;
export const LANE_HEIGHT = 30;
/** How long a lane takes to fold or unfold; matches `--fold-ms` in timeline.css (via --duration-base). */
export const FOLD_MS = 200;

/**
 * `folded`: the row is hidden, because its lane is collapsed or (`foldedInto`) a collapsed parent row
 * holds it; it stays mounted at the header's or parent's y so folding can animate. `depth` is how far
 * it nests under parents in its lane, `children` how many rows nest under it (at any depth), and
 * `expanded` whether they show (always true when it has none).
 */
export type TimelineRowModel = {
  kind: "row";
  node: GraphNode;
  entry: TimelineEntry;
  y: number;
  folded: boolean;
  /** The outermost collapsed parent row it's folded into, when that (not its lane) hides it. */
  foldedInto?: string;
  depth: number;
  children: number;
  expanded: boolean;
};
export type TimelineLaneModel = {
  kind: "lane";
  lane: Lane;
  y: number;
  count: number;
  collapsed: boolean;
  /** Issues in the lane forecast to finish late (epic rows summarize others, so they don't count). */
  late: number;
  /** The envelope of its issues' work (not ghosts or epic rows): a folded lane draws it as one bar. */
  span: Span | null;
};
export type TimelineItem = TimelineRowModel | TimelineLaneModel;
/** A row before placement: every row, including those inside collapsed lanes. */
export type TimelineRowData = { node: GraphNode; entry: TimelineEntry };

export const isLate = (r: TimelineRowData): boolean => !r.node.ghost && !isEpicNode(r.node) && r.entry.varianceDays > 0;

export { entryEnd };

function entryStart(e: TimelineEntry): Day {
  const p = e.progress;
  const starts = [e.projected.start, p.state === "done" ? p.actual.start : p.state === "started" ? p.actualStart : p.forecast.start];
  return minDay(...starts);
}

/**
 * Rows grouped into lanes (or one unlabeled lane), each lane sorted by projected start so
 * dependency arrows mostly run down and to the right. Lanes order by their earliest start,
 * with catch-all lanes last. With `order` (the user's sort), rows follow it instead, and lanes
 * order by their first row under it; pass a comparator that leaves ties (see `ticketComparator`)
 * so start date breaks them. A collapsed lane takes only its header's height; its rows come back
 * `folded` at the header's y. Within a lane, rows nest under their parent's row (see `treeOrder`);
 * a parent in `collapsedParents` hides the rows under it, which come back `folded` at its y.
 * Returns items with their y offsets, the total height, and every row (collapsed or not) for date
 * ranges and counts.
 */
export function layoutRows(
  nodes: readonly GraphNode[],
  timeline: ReadonlyMap<string, TimelineEntry>,
  laneOf: LaneFn | undefined,
  collapsed: ReadonlySet<string> = new Set(),
  order?: CardOrder,
  collapsedParents: ReadonlySet<string> = new Set(),
): { items: TimelineItem[]; height: number; all: TimelineRowData[] } {
  type Row = TimelineRowData;
  const lanes = new Map<string, { lane: Lane; rows: Row[] }>();
  for (const node of nodes) {
    const entry = timeline.get(node.uid);
    if (!entry) continue;
    const lane = laneOf?.(node) ?? { id: "all", label: "" };
    const group = lanes.get(lane.id);
    if (group) group.rows.push({ node, entry });
    else lanes.set(lane.id, { lane, rows: [{ node, entry }] });
  }
  const startOf = (r: Row): Day => r.entry.projected.start;
  // Ghosts have no loaded dates, so they go last instead of sorting by an invented start.
  const byStart = (a: Row, b: Row): number =>
    Number(a.node.ghost) - Number(b.node.ghost) || startOf(a).localeCompare(startOf(b)) || a.node.uid.localeCompare(b.node.uid);
  // Sorted: the sort, then start date, then natural key (CORE-9 before CORE-10). The natural order
  // (no sort) keeps its original start-then-uid ties.
  const bySort =
    (o: CardOrder) =>
    (a: Row, b: Row): number =>
      o(a.node, b.node) ||
      startOf(a).localeCompare(startOf(b)) ||
      naturalCompare(a.node.key, b.node.key) ||
      a.node.uid.localeCompare(b.node.uid);
  const byRow = order ? bySort(order) : byStart;
  const byFirstRow = order ? bySort(order) : (a: Row, b: Row): number => startOf(a).localeCompare(startOf(b));
  const ordered = [...lanes.values()]
    .map((l) => {
      const sorted = [...l.rows].sort(byRow);
      return { lane: l.lane, first: sorted[0], tree: treeOrder(sorted, l.lane.epicUid) };
    })
    .sort((a, b) => Number(!!a.lane.last) - Number(!!b.lane.last) || byFirstRow(a.first, b.first) || a.lane.id.localeCompare(b.lane.id))
    .map(({ lane, tree }) => ({ lane, tree, rows: tree.map((t) => t.row) }));

  const items: TimelineItem[] = [];
  let y = 0;
  for (const { lane, rows, tree } of ordered) {
    const isCollapsed = !!laneOf && collapsed.has(lane.id);
    if (laneOf) {
      items.push({
        kind: "lane",
        lane,
        y,
        count: rows.length,
        collapsed: isCollapsed,
        late: rows.filter(isLate).length,
        span: laneSpan(rows),
      });
      y += LANE_HEIGHT;
    }
    const rowY = new Map<string, number>();
    for (const { row, depth, children, ancestors } of tree) {
      const { node, entry } = row;
      const expanded = children === 0 || !collapsedParents.has(node.uid);
      const foldedInto = isCollapsed ? undefined : outermostCollapsed(ancestors, collapsedParents);
      const rowTop = isCollapsed ? y - LANE_HEIGHT : foldedInto !== undefined ? getOrThrow(rowY, foldedInto) : y;
      rowY.set(node.uid, rowTop);
      items.push({
        kind: "row",
        node,
        entry,
        y: rowTop,
        folded: isCollapsed || foldedInto !== undefined,
        ...(foldedInto !== undefined ? { foldedInto } : {}),
        depth,
        children,
        expanded,
      });
      if (!isCollapsed && foldedInto === undefined) y += ROW_HEIGHT;
    }
  }
  return { items, height: y, all: ordered.flatMap((l) => l.rows) };
}

/** The farthest of `ancestors` (nearest first) that's collapsed: the parent row still drawn for what it folds. */
const outermostCollapsed = (ancestors: readonly string[], collapsed: ReadonlySet<string>): string | undefined =>
  ancestors.filter((a) => collapsed.has(a)).at(-1);

/** A row in tree order: how deep it nests, how many rows nest under it, and its parents in the lane (nearest first). */
type TreeRow<R> = Readonly<{ row: R; depth: number; children: number; ancestors: readonly string[] }>;

/**
 * A lane's rows (already sorted) with each row's children right after it, depth first, and siblings
 * kept in the sorted order, so a parent and everything under it move as one by the parent's place.
 * A row nests only under a parent that's a row of the same lane; an epic lane's own epic isn't a
 * parent here (the lane already stands for it). A parent cycle is broken as `acyclicParents` breaks it.
 */
export function treeOrder<R extends { node: GraphNode }>(rows: readonly R[], laneEpicUid?: string): TreeRow<R>[] {
  const parent = parentsInLane(
    rows.map((r) => r.node),
    laneEpicUid,
  );
  const kids = new Map<string, R[]>();
  for (const r of rows) {
    const p = parent.get(r.node.uid);
    if (p !== undefined) kids.set(p, [...(kids.get(p) ?? []), r]);
  }
  const out: TreeRow<R>[] = [];
  const visit = (r: R, ancestors: readonly string[]): number => {
    const at = out.length;
    out.push({ row: r, depth: ancestors.length, children: 0, ancestors });
    let count = 0;
    for (const c of kids.get(r.node.uid) ?? []) count += 1 + visit(c, [r.node.uid, ...ancestors]);
    out[at] = { ...out[at], children: count };
    return count;
  };
  for (const r of rows) if (!parent.has(r.node.uid)) visit(r, []);
  return out;
}

/** Each of a lane's rows' parent among its rows (see `treeOrder`): never the lane's own epic. */
const parentsInLane = (nodes: readonly GraphNode[], laneEpicUid: string | undefined): Map<string, string> =>
  acyclicParents(nodes.map((n) => (n.parentUid === laneEpicUid ? { uid: n.uid } : { uid: n.uid, parentUid: n.parentUid })));

/** `nodes` grouped into their lanes (one lane when there are none), in first-seen order. */
function byLane(nodes: readonly GraphNode[], laneOf: LaneFn | undefined): { lane: Lane; nodes: GraphNode[] }[] {
  const lanes = new Map<string, { lane: Lane; nodes: GraphNode[] }>();
  for (const node of nodes) {
    const lane = laneOf?.(node) ?? { id: "all", label: "" };
    lanes.set(lane.id, { lane, nodes: [...(lanes.get(lane.id)?.nodes ?? []), node] });
  }
  return [...lanes.values()];
}

/** Each row's parent row as the timeline nests them: within its lane, never an epic lane's own epic. */
export function laneParents(nodes: readonly GraphNode[], laneOf: LaneFn | undefined): Map<string, string> {
  return new Map(byLane(nodes, laneOf).flatMap(({ lane, nodes: rows }) => [...parentsInLane(rows, lane.epicUid)]));
}

/**
 * Each row the timeline hides inside a collapsed parent -> the outermost collapsed parent it folds
 * into, nesting as `layoutRows` does (within a lane, never under an epic lane's own epic). Rows in
 * collapsed lanes are mapped too: the lane hides them anyway.
 */
export function foldedRows(
  nodes: readonly GraphNode[],
  laneOf: LaneFn | undefined,
  collapsedParents: ReadonlySet<string>,
): Map<string, string> {
  const out = new Map<string, string>();
  if (collapsedParents.size === 0) return out;
  for (const { lane, nodes: rows } of byLane(nodes, laneOf)) {
    for (const { row, ancestors } of treeOrder(
      rows.map((node) => ({ node })),
      lane.epicUid,
    )) {
      const into = outermostCollapsed(ancestors, collapsedParents);
      if (into !== undefined) out.set(row.node.uid, into);
    }
  }
  return out;
}

/**
 * `edges`, plus each one again from (or to) the parent row a folded end shows as (`folded`, see
 * `foldedRows`), so moving along the arrows drawn from a folded parent reaches what they point at.
 * The originals stay, so a move can still head for the hidden row (and unfold its parent).
 */
export function withFoldedEnds(edges: readonly GraphEdge[], folded: ReadonlyMap<string, string>): GraphEdge[] {
  if (folded.size === 0) return [...edges];
  const extra = edges.flatMap((e): GraphEdge[] => {
    const [source, target] = [folded.get(e.source) ?? e.source, folded.get(e.target) ?? e.target];
    if (source === target || (source === e.source && target === e.target)) return [];
    return [{ ...e, id: `folded:${e.id}`, source, target }];
  });
  return [...edges, ...extra];
}

/** Header flags that end at `right` (px) and are `width` wide; see `stackFlags`. */
/** A lane header's id in `navOrder`: ticket keys never contain spaces, so it can't be a row's uid. */
export const laneStop = (laneId: string): string => `lane ${laneId}`;

/**
 * What the timeline's one Tab stop moves through, top to bottom: each lane header (see `laneStop`)
 * and row as drawn, skipping the rows of folded lanes.
 */
export const navOrder = (items: readonly TimelineItem[]): string[] =>
  items.flatMap((i) => (i.kind === "lane" ? [laneStop(i.lane.id)] : i.folded ? [] : [i.node.uid]));

/**
 * Where focus goes when a row folds away: the parent row it folded into (its uid), else its lane's
 * header (`laneStop`), with that stop's laid-out y; undefined when there's no such row or lane.
 */
export function foldStop(items: readonly TimelineItem[], uid: string): { id: string; y: number } | undefined {
  const row = items.find((i): i is TimelineRowModel => i.kind === "row" && i.node.uid === uid);
  if (row?.foldedInto !== undefined) {
    const parent = row.foldedInto;
    const at = items.find((i) => i.kind === "row" && i.node.uid === parent);
    if (at) return { id: parent, y: at.y };
  }
  const lane = laneContaining(items, uid);
  return lane && { id: laneStop(lane.id), y: lane.y };
}

/**
 * The lane a row sits in (in `items`) and its header's laid-out y, or undefined when there's no
 * such row or no lanes.
 */
export function laneContaining(items: readonly TimelineItem[], uid: string): { id: string; y: number } | undefined {
  let lane: TimelineLaneModel | undefined;
  for (const i of items) {
    if (i.kind === "lane") lane = i;
    else if (i.node.uid === uid) return lane && { id: lane.lane.id, y: lane.y };
  }
  return undefined;
}

/** Keys that move the timeline's Tab stop through `navOrder`, without modifiers. */
type RoveInput = Readonly<{
  key: string;
  index: number;
  /** Each item's y, in `navOrder`. */
  ys: readonly number[];
  /** The height of the view below the sticky axis, for PgUp/PgDn. */
  screen: number;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}>;

/**
 * Where ↑ ↓ Home End PgUp PgDn move from `index` (kept in range), or null for any other key.
 * PgDn goes to the last item wholly within a screen below this one, PgUp likewise upward, and
 * each moves at least one item.
 */
export function roveKey(k: RoveInput): number | null {
  const last = k.ys.length - 1;
  if (last < 0 || k.altKey || k.ctrlKey || k.metaKey || k.shiftKey) return null;
  const y = k.ys[k.index] ?? 0;
  // A screen shorter than a row still pages one item (each case moves at least one).
  const reach = Math.max(0, k.screen - ROW_HEIGHT);
  const clamp = (i: number): number => Math.min(last, Math.max(0, i));
  switch (k.key) {
    case "ArrowUp":
      return clamp(k.index - 1);
    case "ArrowDown":
      return clamp(k.index + 1);
    case "Home":
      return 0;
    case "End":
      return last;
    case "PageDown":
      return clamp(Math.max(k.index + 1, k.ys.filter((t) => t - y <= reach).length - 1));
    case "PageUp":
      return clamp(
        Math.min(
          k.index - 1,
          k.ys.findIndex((t) => y - t <= reach),
        ),
      );
    default:
      return null;
  }
}

export type Flag = Readonly<{ id: string; right: number; width: number }>;

/** Space kept between flags on one header line, in px. */
const FLAG_GAP = 4;

/**
 * Header lines for flags that would overlap: each flag takes the first line (0 = top) where it
 * clears the flag before it, working left to right. Returns each flag's line.
 */
export function stackFlags(flags: readonly Flag[]): Map<string, number> {
  const lineEnds: number[] = []; // right edge of the last flag on each line
  const lines = new Map<string, number>();
  for (const f of [...flags].sort((a, b) => a.right - b.right)) {
    const left = f.right - f.width;
    const free = lineEnds.findIndex((end) => end + FLAG_GAP <= left);
    const line = free === -1 ? lineEnds.length : free;
    lineEnds[line] = f.right;
    lines.set(f.id, line);
  }
  return lines;
}

/** First and last day shown: everything drawn, plus today and the plan start, with padding. */
export function dayRange(entries: readonly TimelineEntry[], extra: readonly Day[]): { start: Day; end: Day } {
  const starts = [...entries.map(entryStart), ...extra];
  const ends = [...entries.map(entryEnd), ...extra];
  return { start: addDays(minDay(...starts), -3), end: addDays(maxDay(...ends), 7) };
}

export type Tick = { day: Day; label: string; major: boolean };

// In the viewer's language; days are UTC calendar dates, so they're formatted in UTC.
// Gregorian, whatever the locale's default calendar: the tick numbers are Gregorian dates.
const monthName = new Intl.DateTimeFormat(undefined, { month: "short", timeZone: "UTC", calendar: "gregory" });
const weekdayLetter = new Intl.DateTimeFormat(undefined, { weekday: "narrow", timeZone: "UTC", calendar: "gregory" });

/**
 * Axis ticks for a scale: every day, every Monday, or every 1st of the month. A label always says
 * where it is in time: the day scale names the month on the 1st and the first tick ("Nov 1"); the
 * week scale gives the year on its first tick and the first Monday of each year.
 */
export function ticks(range: { start: Day; end: Day }, scale: Scale): Tick[] {
  const out: Tick[] = [];
  for (let d = range.start; d <= range.end; d = addDays(d, 1)) {
    const date = new Date(`${d}T00:00:00Z`);
    const dom = date.getUTCDate();
    const month = monthName.format(date);
    if (scale === "day") {
      const major = dom === 1 || d === range.start;
      out.push({ day: d, label: major ? `${month} ${dom}` : `${weekdayLetter.format(date)} ${dom}`, major });
    } else if (scale === "week" && date.getUTCDay() === 1) {
      const withYear = out.length === 0 || (date.getUTCMonth() === 0 && dom <= 7);
      out.push({ day: d, label: withYear ? `${month} ${dom}, ${date.getUTCFullYear()}` : `${month} ${dom}`, major: dom <= 7 });
    } else if (scale === "month" && dom === 1) out.push({ day: d, label: `${month} ${date.getUTCFullYear()}`, major: true });
  }
  return out;
}

export const xOf = (rangeStart: Day, day: Day, scale: Scale): number => daysBetween(rangeStart, day) * PX_PER_DAY[scale];

/**
 * "+3d over estimate", "2d under estimate", "on estimate": the forecast against the estimate
 * (points × days per point). Not the due date, which is the ◆, so it never says "late".
 */
export function varianceLabel(days: number): string {
  if (days === 0) return "on estimate";
  return days > 0 ? `+${days}d over estimate` : `${-days}d under estimate`;
}

/** Today's local calendar date, matching what the user sees on their clock. */
export const localToday = (): Day => new Date().toLocaleDateString("en-CA");

export type EpicSummary = { projected: Span; work: Span; children: number };

/** The envelope of the rows' work, leaving out ghosts (no dates) and epic rows (they summarize others). */
function laneSpan(rows: readonly TimelineRowData[]): Span | null {
  // Empty spans are undated placeholders (a Done ticket with no dates), not work.
  const spans = rows
    .filter((r) => !r.node.ghost && !isEpicNode(r.node))
    .map((r) => workSpan(r.entry))
    .filter((s) => s.start < s.end);
  return spans.length === 0 ? null : { start: minDay(...spans.map((s) => s.start)), end: maxDay(...spans.map((s) => s.end)) };
}

/** The solid/dotted bar a row draws: actual for done, actual start to forecast end when started, else the forecast. */
export const workSpan = (e: TimelineEntry): Span => {
  const p = e.progress;
  if (p.state === "done") return p.actual;
  if (p.state === "started") return { start: p.actualStart, end: p.forecast.end };
  return p.forecast;
};

/** For each epic with loaded children: the envelope of the children's projected and actual/forecast spans. */
export function summarizeEpics(nodes: readonly GraphNode[], timeline: ReadonlyMap<string, TimelineEntry>): Map<string, EpicSummary> {
  const children = new Map<string, TimelineEntry[]>();
  for (const n of nodes) {
    const e = timeline.get(n.uid);
    if (!n.epic || n.epic.uid === n.uid || !e) continue;
    children.set(n.epic.uid, [...(children.get(n.epic.uid) ?? []), e]);
  }
  // Empty spans are undated placeholders (Done with no dates), not work: left out. All of them
  // empty leaves an empty envelope, which draws nothing and anchors no arrows.
  const envelope = (spans: Span[]): Span => {
    const dated = spans.filter((s) => s.start < s.end);
    if (dated.length === 0) return { start: spans[0].start, end: spans[0].start };
    return { start: minDay(...dated.map((s) => s.start)), end: maxDay(...dated.map((s) => s.end)) };
  };
  return new Map(
    [...children].map(([uid, es]) => [
      uid,
      { projected: envelope(es.map((e) => e.projected)), work: envelope(es.map(workSpan)), children: es.length },
    ]),
  );
}

export const isEpicNode = (n: GraphNode): boolean => n.epic?.uid === n.uid;

/**
 * For each collapsed parent row: the envelope of the work folded into it, which it draws behind its
 * own bar. Ghosts, epic rows and undated placeholders aren't work; a parent with none is left out.
 */
export function foldedSpans(items: readonly TimelineItem[]): Map<string, Span> {
  const under = new Map<string, TimelineRowModel[]>();
  for (const i of items) {
    if (i.kind === "row" && i.foldedInto !== undefined) under.set(i.foldedInto, [...(under.get(i.foldedInto) ?? []), i]);
  }
  const out = new Map<string, Span>();
  for (const [uid, rows] of under) {
    const span = laneSpan(rows);
    if (span) out.set(uid, span);
  }
  return out;
}

/**
 * What a row actually draws, for anchoring arrows: an epic with loaded children draws its
 * children's envelope; an epic without them, like a ghost, draws no bar, so it has no position.
 */
export function drawnBar(
  node: GraphNode,
  entry: TimelineEntry,
  summary: EpicSummary | undefined,
): { entry: TimelineEntry; positionless: boolean } {
  if (summary)
    return {
      entry: { ...entry, projected: summary.projected, progress: { state: "not-started", forecast: summary.work } },
      positionless: summary.work.start >= summary.work.end, // children all undated: nothing to anchor to
    };
  // Ghosts and epics have no dates of their own, and an empty span (a Done ticket with no dates)
  // is a placeholder: arrows to any of these are stubs at the other, dated end.
  const work = workSpan(entry);
  return { entry, positionless: node.ghost || isEpicNode(node) || work.start >= work.end };
}

/**
 * Whether any row that's in both layouts sits at a different height (row uid -> y): rows slide
 * there (their `top` transitions), so the arrows, which jump, are hidden until they land. Rows
 * added or removed don't slide.
 */
export function rowsMoved(prev: ReadonlyMap<string, number>, next: ReadonlyMap<string, number>): boolean {
  for (const [uid, y] of next) {
    const before = prev.get(uid);
    if (before !== undefined && before !== y) return true;
  }
  return false;
}

/**
 * The scrollLeft that puts `day` at fraction `at` of the visible chart (the part of a viewport
 * `viewportWidth` wide beside the sticky label column), never before the chart's start.
 */
export function scrollLeftFor(rangeStart: Day, day: Day, scale: Scale, viewportWidth: number, at: number): number {
  return Math.max(0, xOf(rangeStart, day, scale) - at * Math.max(0, viewportWidth - LABEL_WIDTH));
}

/** The day at fraction `at` of the visible chart, scrolled to `scrollLeft` (the inverse of `scrollLeftFor`). */
export function dayAt(rangeStart: Day, scrollLeft: number, scale: Scale, viewportWidth: number, at: number): Day {
  const x = scrollLeft + at * Math.max(0, viewportWidth - LABEL_WIDTH);
  return addDays(rangeStart, Math.round(x / PX_PER_DAY[scale]));
}

/** "Oct 5 – Oct 7": a half-open span's first and last days; "dates unknown" for an empty one. */
export const spanLabel = (s: Span): string => (s.start < s.end ? `${fmtDay(s.start)} – ${fmtDay(addDays(s.end, -1))}` : "dates unknown");

/**
 * How wide the chart must be (from its start) for the day at `x` to scroll to fraction `at` of the
 * visible chart: the browser can't scroll past the end, so without this room a Today near the end
 * stays wherever the scroll stops.
 */
export const roomAfter = (x: number, viewportWidth: number, at: number): number => x + (1 - at) * Math.max(0, viewportWidth - LABEL_WIDTH);

/** The width of a box from `left` to `right` that a drawer starting at `drawerLeft` leaves uncovered. */
export const unobscuredWidth = (left: number, right: number, drawerLeft?: number): number =>
  Math.max(0, (drawerLeft !== undefined && drawerLeft < right ? Math.max(left, drawerLeft) : right) - left);

type ArrowFlags = Partial<Readonly<{ violated: boolean; inCycle: boolean; critical: boolean; dimmed: boolean }>>;

/** What a folded row is drawn as (see `mergeFoldedArrows`): its collapsed lane's line, or the parent row it folded into. */
export type FoldEnd = Readonly<{ lane: string } | { row: string }>;

/**
 * One arrow per pair of ends, where every row folded into the same place is the same end
 * (`folded`: row uid -> its folded lane, or the parent row it folded into; folded rows only), and
 * a row folded into a parent is that parent: several tickets in a folded lane linked to one ticket
 * would otherwise draw overlapping arrows from the lane's line. Arrows whose two ends became one
 * (inside one folded lane, or between a parent and a row folded into it) are dropped. The merged arrow is the first of its pair,
 * carrying any warning the others had (a cycle, a late start, the critical path never hides behind
 * a plain arrow), cross-site if any of them is, and dimmed only if all of them were.
 */
export function mergeFoldedArrows<A extends { edge: Readonly<{ source: string; target: string; crossSite?: boolean }> } & ArrowFlags>(
  arrows: readonly A[],
  folded: ReadonlyMap<string, FoldEnd>,
): A[] {
  const end = (uid: string): string => {
    const f = folded.get(uid);
    // Can't run together, whatever the names.
    return JSON.stringify(f === undefined ? ["row", uid] : "lane" in f ? ["lane", f.lane] : ["row", f.row]);
  };
  const merged = new Map<string, A>();
  for (const a of arrows) {
    const [from, to] = [end(a.edge.source), end(a.edge.target)];
    if (from === to) continue;
    const key = JSON.stringify([from, to]);
    const first = merged.get(key);
    merged.set(
      key,
      first === undefined
        ? a
        : {
            ...first,
            // Dotted if any of them crosses sites, as folded epics do (collapse.ts).
            edge: a.edge.crossSite && !first.edge.crossSite ? { ...first.edge, crossSite: true } : first.edge,
            violated: Boolean(first.violated) || Boolean(a.violated),
            inCycle: Boolean(first.inCycle) || Boolean(a.inCycle),
            critical: Boolean(first.critical) || Boolean(a.critical),
            dimmed: Boolean(first.dimmed) && Boolean(a.dimmed),
          },
    );
  }
  return [...merged.values()];
}
