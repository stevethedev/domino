import { describe, expect, it } from "vitest";
import { fmtDay } from "../../format";
import type { TimelineEntry } from "../../../graph/schedule";
import type { GraphEdge, GraphNode } from "../../../graph/types";
import type { Lane } from "../../../graph/layout";
import { ticketComparator } from "../../../graph/sort";
import {
  foldedRows,
  laneParents,
  foldedSpans,
  withFoldedEnds,
  foldStop,
  type FoldEnd,
  type TimelineItem,
  type TimelineRowModel,
  dayAt,
  drawnBar,
  roomAfter,
  unobscuredWidth,
  LABEL_WIDTH,
  LANE_HEIGHT,
  layoutRows,
  laneContaining,
  laneStop,
  mergeFoldedArrows,
  navOrder,
  PX_PER_DAY,
  roveKey,
  ROW_HEIGHT,
  rowsMoved,
  scrollLeftFor,
  spanLabel,
  stackFlags,
  summarizeEpics,
  ticks,
  varianceLabel,
} from "../timelineLayout";

const node = (uid: string, ghost = false): GraphNode => ({
  uid,
  siteId: "a",
  siteLabel: "A",
  key: uid,
  summary: uid,
  issueType: "Story",
  statusName: "To Do",
  statusCategory: "todo",
  url: "",
  ghost,
});
const entry = (start: string): TimelineEntry => ({
  projected: { start, end: start },
  progress: { state: "not-started", forecast: { start, end: start } },
  varianceDays: 0,
});

describe("layoutRows", () => {
  it("orders rows by start, with ghosts (no loaded dates) after real issues", () => {
    const nodes = [node("late"), node("ghost", true), node("early")];
    const timeline = new Map([
      ["late", entry("2026-10-10")],
      ["ghost", entry("2026-10-01")],
      ["early", entry("2026-10-05")],
    ]);
    const { items } = layoutRows(nodes, timeline, undefined);
    expect(items.map((i) => (i.kind === "row" ? i.node.uid : i.lane.id))).toEqual(["early", "late", "ghost"]);
  });
});

describe("layoutRows with sub-issues", () => {
  const child = (uid: string, parentUid: string): GraphNode => ({ ...node(uid), parentUid });
  const uids = (items: readonly TimelineItem[]): string[] => items.map((i) => (i.kind === "row" ? i.node.uid : i.lane.id));
  const rowOf = (items: readonly TimelineItem[], uid: string): TimelineRowModel => {
    const r = items.find((i): i is TimelineRowModel => i.kind === "row" && i.node.uid === uid);
    if (!r) throw new Error(uid);
    return r;
  };
  // p (parent, starts last) holds c2 and c1, and c1 holds g; s is a loose row starting between.
  const nodes = [node("p"), child("c2", "p"), child("c1", "p"), child("g", "c1"), node("s")];
  const timeline = new Map([
    ["p", entry("2026-10-09")],
    ["c1", entry("2026-10-02")],
    ["c2", entry("2026-10-03")],
    ["g", entry("2026-10-01")],
    ["s", entry("2026-10-05")],
  ]);

  it("puts each row's children right under it, depth first, siblings by start, a tree by its root's place", () => {
    const { items } = layoutRows(nodes, timeline, undefined);
    expect(uids(items)).toEqual(["s", "p", "c1", "g", "c2"]);
    expect(["s", "p", "c1", "g", "c2"].map((u) => rowOf(items, u).depth)).toEqual([0, 0, 1, 2, 1]);
    expect(["p", "c1", "g"].map((u) => rowOf(items, u).children)).toEqual([3, 1, 0]);
    expect(rowOf(items, "p").expanded).toBe(true);
  });

  it("folds a collapsed parent's rows into its row: hidden at its y, taking no height, skipped by the Tab stop", () => {
    const { items, height, all } = layoutRows(nodes, timeline, undefined, new Set(), undefined, new Set(["p"]));
    const p = rowOf(items, "p");
    expect(p).toMatchObject({ expanded: false, folded: false });
    for (const u of ["c1", "g", "c2"]) expect(rowOf(items, u)).toMatchObject({ folded: true, foldedInto: "p", y: p.y });
    expect(height).toBe(2 * ROW_HEIGHT);
    expect(navOrder(items)).toEqual(["s", "p"]);
    expect(all).toHaveLength(5); // still counted for the date range
  });

  it("folds into the outermost collapsed parent when parents inside it are collapsed too", () => {
    const { items } = layoutRows(nodes, timeline, undefined, new Set(), undefined, new Set(["p", "c1"]));
    expect(rowOf(items, "g").foldedInto).toBe("p");
    const inner = layoutRows(nodes, timeline, undefined, new Set(), undefined, new Set(["c1"])).items;
    expect(rowOf(inner, "g")).toMatchObject({ foldedInto: "c1", folded: true });
    expect(rowOf(inner, "c2").folded).toBe(false);
  });

  it("nests only within a lane: a child in another lane, or whose parent isn't shown, sits flat", () => {
    const laneOf = (n: GraphNode): Lane => ({ id: n.uid === "c2" ? "other" : "main", label: "" });
    const { items } = layoutRows([...nodes, child("orphan", "gone")], new Map([...timeline, ["orphan", entry("2026-10-04")]]), laneOf);
    expect(rowOf(items, "c2").depth).toBe(0);
    expect(rowOf(items, "orphan").depth).toBe(0);
    expect(rowOf(items, "p").children).toBe(2);
  });

  it("doesn't nest under an epic lane's own epic: the lane already stands for it", () => {
    const laneOf = (): Lane => ({ id: "epic:p", label: "P", epicUid: "p" });
    const { items } = layoutRows(nodes, timeline, laneOf);
    expect(rowOf(items, "c1").depth).toBe(0);
    expect(rowOf(items, "g").depth).toBe(1);
    expect(rowOf(items, "p").children).toBe(0);
  });

  it("orders siblings by the user's sort, keeping children under their parent", () => {
    const byKeyDesc = (a: GraphNode, b: GraphNode): number => b.key.localeCompare(a.key);
    const { items } = layoutRows(nodes, timeline, undefined, new Set(), byKeyDesc);
    expect(uids(items)).toEqual(["s", "p", "c2", "c1", "g"]);
  });

  it("keeps rows caught in a parent cycle, as a tree of their own", () => {
    const { items } = layoutRows(
      [child("x", "y"), child("y", "x")],
      new Map([
        ["x", entry("2026-10-01")],
        ["y", entry("2026-10-02")],
      ]),
      undefined,
    );
    expect(uids(items)).toEqual(["x", "y"]);
    expect(rowOf(items, "y").depth).toBe(1);
  });

  it("hands focus from a row folded away to the parent it folded into, else to its lane's header", () => {
    const laneOf = (): Lane => ({ id: "main", label: "" });
    const parentFolded = layoutRows(nodes, timeline, laneOf, new Set(), undefined, new Set(["p"])).items;
    expect(foldStop(parentFolded, "g")).toEqual({ id: "p", y: rowOf(parentFolded, "p").y });
    const laneFolded = layoutRows(nodes, timeline, laneOf, new Set(["main"]), undefined, new Set(["p"])).items;
    expect(rowOf(laneFolded, "g").foldedInto).toBeUndefined();
    expect(foldStop(laneFolded, "g")).toEqual({ id: laneStop("main"), y: 0 });
  });

  it("gives a collapsed parent the envelope of the work folded into it", () => {
    const work = (start: string, end: string): TimelineEntry => ({
      projected: { start, end },
      progress: { state: "not-started", forecast: { start, end } },
      varianceDays: 0,
    });
    const dated = new Map([
      ["p", work("2026-10-01", "2026-10-02")],
      ["c1", work("2026-10-03", "2026-10-05")],
      ["c2", work("2026-10-04", "2026-10-09")],
      ["g", work("2026-10-02", "2026-10-03")],
      ["s", work("2026-10-01", "2026-10-02")],
    ]);
    const { items } = layoutRows(nodes, dated, undefined, new Set(), undefined, new Set(["p"]));
    expect(foldedSpans(items)).toEqual(new Map([["p", { start: "2026-10-02", end: "2026-10-09" }]]));
    expect(foldedSpans(layoutRows(nodes, dated, undefined).items).size).toBe(0);
  });
});

describe("foldedRows", () => {
  const child = (uid: string, parentUid: string): GraphNode => ({ ...node(uid), parentUid });
  const nodes = [node("p"), child("c", "p"), child("g", "c"), child("far", "p")];

  it("maps each row a collapsed parent hides to the outermost one, as the timeline folds them", () => {
    expect(foldedRows(nodes, undefined, new Set(["p", "c"]))).toEqual(
      new Map([
        ["c", "p"],
        ["g", "p"],
        ["far", "p"],
      ]),
    );
    expect(foldedRows(nodes, undefined, new Set())).toEqual(new Map());
  });

  it("folds only within a lane, and never into an epic lane's own epic", () => {
    const byLane = (n: GraphNode): Lane => ({ id: n.uid === "far" ? "other" : "main", label: "" });
    expect(foldedRows(nodes, byLane, new Set(["p"]))).toEqual(
      new Map([
        ["c", "p"],
        ["g", "p"],
      ]),
    );
    const epicLane = (): Lane => ({ id: "epic:p", label: "P", epicUid: "p" });
    expect(foldedRows(nodes, epicLane, new Set(["p", "c"]))).toEqual(new Map([["g", "c"]]));
  });
});

describe("laneParents", () => {
  const child = (uid: string, parentUid: string): GraphNode => ({ ...node(uid), parentUid });
  const nodes = [node("p"), child("c", "p"), child("far", "p")];

  it("gives each row its parent row in the same lane only, never an epic lane's own epic", () => {
    expect(laneParents(nodes, undefined)).toEqual(
      new Map([
        ["c", "p"],
        ["far", "p"],
      ]),
    );
    const byLane = (n: GraphNode): Lane => ({ id: n.uid === "far" ? "other" : "main", label: "" });
    expect(laneParents(nodes, byLane)).toEqual(new Map([["c", "p"]]));
    expect(laneParents(nodes, () => ({ id: "epic:p", label: "P", epicUid: "p" }))).toEqual(new Map());
  });
});

describe("withFoldedEnds", () => {
  const edge = (id: string, source: string, target: string): GraphEdge => ({
    id,
    source,
    target,
    kind: "blocks",
    linkType: "blocks",
    linkId: id,
    crossSite: false,
  });

  it("adds each link again from the parent its folded end shows as, keeping the original to reach the hidden row", () => {
    const out = withFoldedEnds([edge("1", "c", "x"), edge("2", "y", "c"), edge("3", "a", "b")], new Map([["c", "p"]]));
    expect(out.map((e) => [e.source, e.target])).toEqual([
      ["c", "x"],
      ["y", "c"],
      ["a", "b"],
      ["p", "x"],
      ["y", "p"],
    ]);
  });

  it("adds no link between a parent and a row folded into it", () => {
    expect(withFoldedEnds([edge("1", "c", "p")], new Map([["c", "p"]]))).toHaveLength(1);
  });
});

describe("layoutRows with collapsed lanes", () => {
  const laneOf = (n: GraphNode): Lane => ({ id: `lane:${n.uid[0]}`, label: n.uid[0] });
  const late = (start: string, end: string): TimelineEntry => ({
    projected: { start, end: start },
    progress: { state: "not-started", forecast: { start, end } },
    varianceDays: 2,
  });
  const nodes = [node("a1"), node("a2"), node("b1"), node("aGhost", true)];
  const timeline = new Map([
    ["a1", entry("2026-10-05")],
    ["a2", late("2026-10-08", "2026-10-20")],
    ["b1", entry("2026-10-06")],
    ["aGhost", entry("2026-09-01")],
  ]);

  it("folds a collapsed lane's rows under its header (still mounted, for animation) and takes only the header's height", () => {
    const { items, height } = layoutRows(nodes, timeline, laneOf, new Set(["lane:a"]));
    const shown = (i: (typeof items)[number]): string =>
      i.kind === "row" ? `${i.node.uid}@${i.y}${i.folded ? " folded" : ""}` : `[${i.lane.id}${i.collapsed ? " collapsed" : ""}]@${i.y}`;
    expect(items.map(shown)).toEqual([
      "[lane:a collapsed]@0",
      "a1@0 folded",
      "a2@0 folded",
      "aGhost@0 folded",
      `[lane:b]@${LANE_HEIGHT}`,
      `b1@${2 * LANE_HEIGHT}`,
    ]);
    const header = items[0];
    expect(header.kind === "lane" && [header.count, header.late]).toEqual([3, 1]);
    expect(height).toBe(2 * LANE_HEIGHT + ROW_HEIGHT);
  });

  it("gives each lane the span of its issues' work, for a folded lane's summary bar (ghosts have no dates)", () => {
    const { items } = layoutRows(nodes, timeline, laneOf, new Set(["lane:a"]));
    const header = items[0];
    // a1's zero-length span (this file's `entry` helper) counts as undated and is left out.
    expect(header.kind === "lane" && header.span).toEqual({ start: "2026-10-08", end: "2026-10-20" });
  });

  it("still returns every row, so date ranges and counts don't change when a lane folds", () => {
    const open = layoutRows(nodes, timeline, laneOf);
    const folded = layoutRows(nodes, timeline, laneOf, new Set(["lane:a", "lane:b"]));
    expect(folded.all.map((r) => r.node.uid)).toEqual(open.all.map((r) => r.node.uid));
  });

  it("ignores collapse without grouping (there's no header to fold into)", () => {
    const { items } = layoutRows(nodes, timeline, undefined, new Set(["all"]));
    expect(items.filter((i) => i.kind === "row" && !i.folded)).toHaveLength(4);
  });
});

describe("stackFlags", () => {
  it("keeps flags that clear each other on one line", () => {
    const lines = stackFlags([
      { id: "a", right: 100, width: 50 },
      { id: "b", right: 200, width: 50 },
    ]);
    expect([...lines]).toEqual([
      ["a", 0],
      ["b", 0],
    ]);
  });

  it("moves an overlapping flag to the next free line, and reuses lines once clear", () => {
    const lines = stackFlags([
      { id: "c", right: 300, width: 80 }, // clears a: back on line 0
      { id: "b", right: 130, width: 80 }, // overlaps a (ends at 100, b starts at 50)
      { id: "a", right: 100, width: 80 },
    ]);
    expect(lines.get("a")).toBe(0);
    expect(lines.get("b")).toBe(1);
    expect(lines.get("c")).toBe(0);
  });

  it("needs the gap between flags on a line", () => {
    const lines = stackFlags([
      { id: "a", right: 100, width: 50 },
      { id: "b", right: 152, width: 50 }, // starts at 102: only 2px after a
    ]);
    expect(lines.get("b")).toBe(1);
  });
});

describe("layoutRows with a sort", () => {
  const byUidDesc = (a: GraphNode, b: GraphNode): number => Number(a.ghost) - Number(b.ghost) || b.uid.localeCompare(a.uid);
  const rowsOf = (items: ReturnType<typeof layoutRows>["items"]): string[] => items.map((i) => (i.kind === "row" ? i.node.uid : i.lane.id));

  it("orders rows by the sort instead of start date, ghosts still last", () => {
    const nodes = [node("a1"), node("a3"), node("g", true), node("a2")];
    const timeline = new Map([
      ["a1", entry("2026-10-01")],
      ["a2", entry("2026-10-02")],
      ["a3", entry("2026-10-03")],
      ["g", entry("2026-09-01")],
    ]);
    expect(rowsOf(layoutRows(nodes, timeline, undefined, new Set(), byUidDesc).items)).toEqual(["a3", "a2", "a1", "g"]);
  });

  it("falls back to start date on ties", () => {
    const tie = (): number => 0;
    const nodes = [node("late"), node("early")];
    const timeline = new Map([
      ["late", entry("2026-10-10")],
      ["early", entry("2026-10-05")],
    ]);
    expect(rowsOf(layoutRows(nodes, timeline, undefined, new Set(), tie).items)).toEqual(["early", "late"]);
  });

  it("with the real comparator, breaks ties by start date before key", () => {
    // Same priority; key order (A-1, A-2) is the opposite of start order.
    const nodes = [
      { ...node("A-1"), key: "A-1", priority: { name: "High", rank: 1 } },
      { ...node("A-2"), key: "A-2", priority: { name: "High", rank: 1 } },
    ];
    const timeline = new Map([
      ["A-1", entry("2026-10-20")],
      ["A-2", entry("2026-10-05")],
    ]);
    const order = ticketComparator(
      { key: "priority", reversed: false },
      { openBlockers: new Map(), downstream: new Map(), forecast: new Map() },
      { ties: "leave" },
    );
    expect(rowsOf(layoutRows(nodes, timeline, undefined, new Set(), order ?? undefined).items)).toEqual(["A-2", "A-1"]);
  });

  it("with the real comparator, breaks value-and-start ties by natural key (CORE-9 before CORE-10)", () => {
    const nodes = [
      { ...node("a:CORE-10"), key: "CORE-10", priority: { name: "High", rank: 1 } },
      { ...node("a:CORE-9"), key: "CORE-9", priority: { name: "High", rank: 1 } },
    ];
    const timeline = new Map([
      ["a:CORE-10", entry("2026-10-05")],
      ["a:CORE-9", entry("2026-10-05")],
    ]);
    const order = ticketComparator(
      { key: "priority", reversed: false },
      { openBlockers: new Map(), downstream: new Map(), forecast: new Map() },
      { ties: "leave" },
    );
    expect(rowsOf(layoutRows(nodes, timeline, undefined, new Set(), order ?? undefined).items)).toEqual(["a:CORE-9", "a:CORE-10"]);
  });

  it("orders lanes by their first row under the sort, catch-alls last", () => {
    const laneOf = (n: GraphNode): Lane =>
      n.uid.startsWith("z") ? { id: "lane:none", label: "None", last: true } : { id: `lane:${n.uid[0]}`, label: n.uid[0] };
    const nodes = [node("a1"), node("b1"), node("z9")];
    const timeline = new Map([
      ["a1", entry("2026-10-01")],
      ["b1", entry("2026-10-05")],
      ["z9", entry("2026-09-01")],
    ]);
    const lanes = layoutRows(nodes, timeline, laneOf, new Set(), byUidDesc).items.flatMap((i) => (i.kind === "lane" ? [i.lane.id] : []));
    expect(lanes).toEqual(["lane:b", "lane:a", "lane:none"]);
  });
});

describe("rowsMoved", () => {
  const at = (entries: [string, number][]): ReadonlyMap<string, number> => new Map(entries);
  it("is true when a row that's in both layouts is at a new height", () => {
    expect(
      rowsMoved(
        at([
          ["a", 0],
          ["b", 40],
        ]),
        at([
          ["a", 40],
          ["b", 0],
        ]),
      ),
    ).toBe(true);
  });
  it("is false when rows stay put, even if rows were added or removed", () => {
    expect(
      rowsMoved(
        at([
          ["a", 0],
          ["b", 40],
        ]),
        at([
          ["a", 0],
          ["b", 40],
        ]),
      ),
    ).toBe(false);
    expect(
      rowsMoved(
        at([["a", 0]]),
        at([
          ["a", 0],
          ["c", 40],
        ]),
      ),
    ).toBe(false);
    expect(
      rowsMoved(
        at([
          ["a", 0],
          ["b", 40],
        ]),
        at([["a", 0]]),
      ),
    ).toBe(false);
  });
});

describe("ticks", () => {
  const month = (d: string): string =>
    new Intl.DateTimeFormat(undefined, { month: "short", timeZone: "UTC", calendar: "gregory" }).format(new Date(`${d}T00:00:00Z`));

  it("names the month on the day scale where it starts, and on the first tick", () => {
    const t = ticks({ start: "2026-10-30", end: "2026-11-02" }, "day");
    expect(t[0].label).toContain(month("2026-10-30"));
    expect(t[0].label).toContain("30");
    const first = t.find((x) => x.day === "2026-11-01");
    expect(first?.label).toContain(month("2026-11-01"));
    expect(first?.major).toBe(true);
    expect(t.find((x) => x.day === "2026-10-31")?.label).not.toContain(month("2026-10-31")); // ordinary days stay short
  });

  it("gives the year on the week scale on the first tick and where a year begins", () => {
    const t = ticks({ start: "2026-12-14", end: "2027-01-12" }, "week");
    expect(t[0].label).toContain("2026");
    expect(t.find((x) => x.day === "2027-01-04")?.label).toContain("2027");
    expect(t.find((x) => x.day === "2026-12-21")?.label).not.toContain("2026");
  });
});

describe("varianceLabel", () => {
  // Measured against the estimate, not the due date (the ◆), so it never says "late".
  it("says how the forecast compares with the estimate", () => {
    expect(varianceLabel(3)).toBe("+3d over estimate");
    expect(varianceLabel(-2)).toBe("2d under estimate");
    expect(varianceLabel(0)).toBe("on estimate");
  });
});

describe("scrolling to a day", () => {
  const width = LABEL_WIDTH + 800; // 800px of chart beside the sticky labels

  it("puts a day at a fraction of the visible chart, never before the start", () => {
    // Day 40 at day scale is 1120px in; a quarter of 800px is 200px.
    expect(scrollLeftFor("2026-01-01", "2026-02-10", "day", width, 0.25)).toBe(40 * PX_PER_DAY.day - 200);
    expect(scrollLeftFor("2026-01-01", "2026-01-02", "day", width, 0.25)).toBe(0);
  });

  it("reads back the day at that fraction, so a new scale can keep it in place", () => {
    const left = scrollLeftFor("2026-01-01", "2026-02-10", "week", width, 0.5);
    expect(dayAt("2026-01-01", left, "week", width, 0.5)).toBe("2026-02-10");
  });
});

describe("spanLabel", () => {
  it("names the first and last days, or says the dates are unknown for an empty span", () => {
    expect(spanLabel({ start: "2026-10-05", end: "2026-10-08" })).toBe(`${fmtDay("2026-10-05")} – ${fmtDay("2026-10-07")}`);
    expect(spanLabel({ start: "2026-10-05", end: "2026-10-05" })).toBe("dates unknown");
  });
});

describe("lane span with undated work", () => {
  it("leaves out an empty (undated) span", () => {
    const undated: TimelineEntry = {
      projected: { start: "2026-10-05", end: "2026-10-05" },
      progress: { state: "unknown", forecast: { start: "2026-10-05", end: "2026-10-05" } },
      varianceDays: 0,
    };
    const dated: TimelineEntry = {
      projected: { start: "2026-10-01", end: "2026-10-03" },
      progress: { state: "not-started", forecast: { start: "2026-10-01", end: "2026-10-03" } },
      varianceDays: 0,
    };
    const laneOf = (): Lane => ({ id: "l", label: "L" });
    const { items } = layoutRows(
      [node("u"), node("d")],
      new Map([
        ["u", undated],
        ["d", dated],
      ]),
      laneOf,
      new Set(["l"]),
    );
    const header = items[0];
    expect(header.kind === "lane" && header.span).toEqual({ start: "2026-10-01", end: "2026-10-03" });
    const onlyUndated = layoutRows([node("u")], new Map([["u", undated]]), laneOf, new Set(["l"])).items[0];
    expect(onlyUndated.kind === "lane" && onlyUndated.span).toBeNull();
  });
});

describe("drawnBar", () => {
  it("treats an undated (empty-span) Done ticket as having no position, like a ghost", () => {
    const undated: TimelineEntry = {
      projected: { start: "2026-10-05", end: "2026-10-05" },
      progress: { state: "unknown", forecast: { start: "2026-10-05", end: "2026-10-05" } },
      varianceDays: 0,
    };
    expect(drawnBar(node("u"), undated, undefined).positionless).toBe(true);
    expect(drawnBar(node("d"), entry("2026-10-05"), undefined).positionless).toBe(true); // the test helper's empty span too
  });

  it("treats an epic summary with no dated work as having no position", () => {
    const empty = { start: "2026-10-05", end: "2026-10-05" };
    expect(drawnBar(node("e"), entry("2026-10-05"), { projected: empty, work: empty, children: 2 }).positionless).toBe(true);
    const dated = { start: "2026-10-05", end: "2026-10-08" };
    expect(drawnBar(node("e"), entry("2026-10-05"), { projected: dated, work: dated, children: 2 }).positionless).toBe(false);
  });
});

describe("roomAfter", () => {
  it("leaves enough chart after today to scroll it a quarter of the way in", () => {
    // 800px of visible chart: today at a quarter needs 600px after it.
    expect(roomAfter(1000, LABEL_WIDTH + 800, 0.25)).toBe(1600);
  });
});

describe("unobscuredWidth", () => {
  it("is the box's width, less what the details drawer covers on its right", () => {
    expect(unobscuredWidth(100, 1100)).toBe(1000);
    expect(unobscuredWidth(100, 1100, 740)).toBe(640);
    expect(unobscuredWidth(100, 1100, 1200)).toBe(1000); // a drawer elsewhere covers nothing
  });
});

describe("summarizeEpics with undated children", () => {
  const child = (uid: string): GraphNode => ({ ...node(uid), epic: { uid: "E", key: "E", summary: "Epic", url: "" } });
  const span = (start: string, end: string): TimelineEntry => ({
    projected: { start, end },
    progress: { state: "not-started", forecast: { start, end } },
    varianceDays: 0,
  });

  it("leaves an undated child's empty placeholder out of the epic's envelope", () => {
    const e = summarizeEpics(
      [child("a"), child("b")],
      new Map([
        ["a", span("2026-09-29", "2026-09-30")],
        ["b", span("2026-10-05", "2026-10-05")],
      ]),
    ).get("E");
    expect(e?.work).toEqual({ start: "2026-09-29", end: "2026-09-30" });
    expect(e?.projected).toEqual({ start: "2026-09-29", end: "2026-09-30" });
  });
});

type Flags = { violated: boolean; inCycle: boolean; critical: boolean; dimmed: boolean };

describe("mergeFoldedArrows", () => {
  const arrow = (id: string, source: string, target: string): { edge: { id: string; source: string; target: string } } => ({
    edge: { id, source, target },
  });

  it("draws one arrow per pair of ends, a folded lane counting as one end", () => {
    const folded = new Map<string, FoldEnd>([
      ["a1", { lane: "A" }],
      ["a2", { lane: "A" }],
    ]);
    const kept = mergeFoldedArrows([arrow("1", "a1", "x"), arrow("2", "a2", "x"), arrow("3", "a1", "y"), arrow("4", "z", "x")], folded);
    expect(kept.map((a) => a.edge.id)).toEqual(["1", "3", "4"]);
  });

  it("keeps the warnings of the arrows it merges: a cycle or late start never hides behind a plain one", () => {
    const flagged = (id: string, source: string, f: Partial<Flags>): { edge: { id: string; source: string; target: string } } & Flags => ({
      edge: { id, source, target: "x" },
      violated: false,
      inCycle: false,
      critical: false,
      dimmed: true,
      ...f,
    });
    const [merged] = mergeFoldedArrows(
      [flagged("1", "a1", {}), flagged("2", "a2", { inCycle: true, violated: true, dimmed: false })],
      new Map<string, FoldEnd>([
        ["a1", { lane: "A" }],
        ["a2", { lane: "A" }],
      ]),
    );
    expect(merged).toMatchObject({ inCycle: true, violated: true, critical: false, dimmed: false });
  });

  it("draws the merged arrow cross-site when any arrow it merges is", () => {
    const edge = (
      id: string,
      source: string,
      crossSite: boolean,
    ): { edge: { id: string; source: string; target: string; crossSite?: boolean } } => ({
      edge: { id, source, target: "x", ...(crossSite && { crossSite }) },
    });
    const [merged] = mergeFoldedArrows(
      [edge("1", "a1", false), edge("2", "a2", true)],
      new Map<string, FoldEnd>([
        ["a1", { lane: "A" }],
        ["a2", { lane: "A" }],
      ]),
    );
    expect(merged.edge).toMatchObject({ id: "1", crossSite: true });
  });

  it("never mistakes one pair of ends for another, whatever the lane names", () => {
    // Lane ids carry display names; joined with a separator, these two pairs would read the same.
    // "lane:p→lane:q" + "row:r" and "lane:p" + "lane:q→row:r" both join to "lane:p→lane:q→row:r".
    const folded = new Map<string, FoldEnd>([
      ["a", { lane: "p→lane:q" }],
      ["b", { lane: "p" }],
      ["c", { lane: "q→row:r" }],
    ]);
    const kept = mergeFoldedArrows([arrow("1", "a", "r"), arrow("2", "b", "c")], folded);
    expect(kept.map((a) => a.edge.id)).toEqual(["1", "2"]);
  });

  it("treats a row folded into a parent as that parent, dropping arrows between them", () => {
    const folded = new Map<string, FoldEnd>([
      ["c1", { row: "p" }],
      ["c2", { row: "p" }],
    ]);
    const kept = mergeFoldedArrows(
      [arrow("1", "c1", "x"), arrow("2", "c2", "x"), arrow("3", "p", "x"), arrow("4", "c1", "p"), arrow("5", "c1", "c2")],
      folded,
    );
    expect(kept.map((a) => a.edge.id)).toEqual(["1"]);
  });

  it("keeps every arrow between unfolded rows", () => {
    expect(mergeFoldedArrows([arrow("1", "a", "x"), arrow("2", "b", "x")], new Map()).map((a) => a.edge.id)).toEqual(["1", "2"]);
  });
});

describe("navOrder", () => {
  const laneOf = (n: GraphNode): Lane => ({ id: `lane:${n.uid[0]}`, label: n.uid[0] });
  const nodes = [node("a1"), node("a2"), node("b1")];
  const timeline = new Map([
    ["a1", entry("2026-10-01")],
    ["a2", entry("2026-10-02")],
    ["b1", entry("2026-10-03")],
  ]);

  it("is every lane header and row in screen order, so ↑/↓ walk the timeline as drawn", () => {
    expect(navOrder(layoutRows(nodes, timeline, laneOf).items)).toEqual([laneStop("lane:a"), "a1", "a2", laneStop("lane:b"), "b1"]);
  });

  it("skips the rows of a folded lane, but keeps its header", () => {
    expect(navOrder(layoutRows(nodes, timeline, laneOf, new Set(["lane:a"])).items)).toEqual([
      laneStop("lane:a"),
      laneStop("lane:b"),
      "b1",
    ]);
  });

  it("is just the rows when nothing is grouped", () => {
    expect(navOrder(layoutRows(nodes, timeline, undefined).items)).toEqual(["a1", "a2", "b1"]);
  });

  // Ticket keys never contain spaces, so a header's id can't be mistaken for a row's.
  it("names a lane's header apart from any row", () => {
    expect(laneStop("lane:a")).toBe("lane lane:a");
  });
});

describe("roveKey", () => {
  // Ten rows, 40px apart; a screen below the axis of 200px.
  const rows = Array.from({ length: 10 }, (_, n) => n * 40);
  const at = (
    key: string,
    index: number,
    mods: Partial<Record<"altKey" | "ctrlKey" | "metaKey" | "shiftKey", boolean>> = {},
  ): number | null => roveKey({ key, index, ys: rows, screen: 200, ...mods });

  it("moves one item with ↑/↓, stopping at the ends", () => {
    expect(at("ArrowDown", 3)).toBe(4);
    expect(at("ArrowUp", 3)).toBe(2);
    expect(at("ArrowUp", 0)).toBe(0);
    expect(at("ArrowDown", 9)).toBe(9);
  });

  it("goes to the ends with Home/End, and a screen at a time with PgUp/PgDn", () => {
    expect(at("Home", 5)).toBe(0);
    expect(at("End", 5)).toBe(9);
    expect(at("PageDown", 3)).toBe(7);
    expect(at("PageDown", 8)).toBe(9);
    expect(at("PageUp", 3)).toBe(0);
    expect(at("PageUp", 7)).toBe(3);
  });

  // The sticky axis isn't screen: four release lines leave 298px of a 400px view.
  it("pages by what fits below the axis, to the last item wholly in view", () => {
    expect(roveKey({ key: "PageDown", index: 0, ys: Array.from({ length: 11 }, (_, n) => n * 40), screen: 298 })).toBe(6);
  });

  // Lane headers are shorter than rows, so a screen holds a mix: page by where items are, not a count.
  it("pages by where items are, with lane headers among the rows", () => {
    const ys = [0, 30, 70, 110, 140, 180, 220, 260, 300];
    expect(roveKey({ key: "PageDown", index: 0, ys, screen: 200 })).toBe(4);
    expect(roveKey({ key: "PageUp", index: 8, ys, screen: 200 })).toBe(4);
  });

  it("always moves at least one item, even on a screen shorter than a row", () => {
    expect(roveKey({ key: "PageDown", index: 2, ys: rows, screen: 10 })).toBe(3);
    expect(roveKey({ key: "PageUp", index: 2, ys: rows, screen: 10 })).toBe(1);
    expect(roveKey({ key: "PageUp", index: 9, ys: rows, screen: 10 })).toBe(8);
    expect(roveKey({ key: "PageDown", index: 0, ys: rows, screen: 10 })).toBe(1);
  });

  it("leaves other keys, and any key with a modifier, alone", () => {
    expect(at("ArrowLeft", 3)).toBeNull();
    expect(at("Enter", 3)).toBeNull();
    expect(at("ArrowDown", 3, { shiftKey: true })).toBeNull();
    expect(at("End", 3, { metaKey: true })).toBeNull();
  });

  it("does nothing in an empty timeline", () => {
    expect(roveKey({ key: "ArrowDown", index: 0, ys: [], screen: 200 })).toBeNull();
  });
});

describe("laneContaining", () => {
  const laneOf = (n: GraphNode): Lane => ({ id: `lane:${n.uid[0]}`, label: n.uid[0] });
  const { items } = layoutRows(
    [node("a1"), node("b1")],
    new Map([
      ["a1", entry("2026-10-01")],
      ["b1", entry("2026-10-02")],
    ]),
    laneOf,
  );

  // With its final y, so focus handed to it while lanes fold scrolls to where it ends up.
  it("is the lane a row sits in, and where its header is laid out", () => {
    expect(laneContaining(items, "a1")).toEqual({ id: "lane:a", y: 0 });
    expect(laneContaining(items, "b1")).toEqual({ id: "lane:b", y: LANE_HEIGHT + ROW_HEIGHT });
  });

  // Not the last lane looked at: a row that isn't drawn has no lane.
  it("is undefined for a row that isn't there", () => {
    expect(laneContaining(items, "gone")).toBeUndefined();
  });
});
