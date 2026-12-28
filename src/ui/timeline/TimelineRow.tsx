import { memo, type ReactElement } from "react";
import { fmtDay } from "../format";
import { MOVE_KEYS, type Move, type PreviewKey } from "../../graph/traverse";
import { addDays, maxDay, type Day, type Span } from "../../graph/schedule";
import type { GraphNode } from "../../graph/types";
import type { Aging } from "../../graph/aging";
import { CHANGE_LABEL, type ChangeKind } from "../../graph/changes";
import {
  AgingBadge,
  agingDescription,
  CappedBadges,
  ChangeTag,
  CriticalTag,
  ISSUE_DETAIL_ID,
  ReadyTag,
  TraverseHint,
  TypeIcon,
} from "../IssueCard";
import type { RoveEvent } from "./TimelineLane";
import { useAnswerFocusRequest } from "../focusRequest";
import {
  BADGE_ROOM,
  entryEnd,
  PX_PER_DAY,
  varianceLabel,
  xOf,
  type EpicSummary,
  type Scale,
  type TimelineRowModel,
  spanLabel,
} from "./timelineLayout";

/** Spans are half-open; people read the last day inclusively. */
const spanText = spanLabel;

export type RowFlags = {
  dimmed: boolean;
  critical: boolean;
  ready: boolean;
  aging?: Aging;
  change?: ChangeKind;
  /** Set while the focused row's ← (upstream) or → (downstream) would come here. */
  preview?: PreviewKey;
  /** Releases this issue is forecast to finish after. */
  missedReleases?: readonly string[];
  /** Another scope is loading: the row is out of reach (see the faded view in App). */
  stale?: boolean;
};

/** What the variance badge measures, since it isn't the due date. */
const VARIANCE_HINT =
  "Forecast finish against the estimate (story points × Days / point, from when it started or could start), in working days. Due dates are the ◆.";

const missesText = (names: readonly string[]): string =>
  `forecast to miss ${names.length === 1 ? "release" : "releases"} ${names.join(", ")}`;

function describe(node: GraphNode, row: TimelineRowModel, critical: boolean): string {
  const p = row.entry.progress;
  const parts = [`${node.key}, ${node.summary}`, `status ${node.statusName}`, `projected ${spanText(row.entry.projected)}`];
  if (p.state === "done")
    parts.push(p.startUnknown ? `resolved ${fmtDay(p.actual.start)}, start date unknown` : `actual ${spanText(p.actual)}`);
  if (p.state === "started") parts.push(`started ${fmtDay(p.actualStart)}, forecast finish ${fmtDay(addDays(p.forecast.end, -1))}`);
  if (p.state === "not-started") parts.push(`not started, forecast ${spanText(p.forecast)}`);
  if (p.state === "unknown") parts.push(node.statusCategory === "done" ? "done, dates unknown" : "start date unknown");
  if (node.dates?.due) parts.push(`due ${fmtDay(node.dates.due)}`);
  if (p.state !== "unknown" && !(p.state === "done" && p.startUnknown)) parts.push(varianceLabel(row.entry.varianceDays));
  if (critical) parts.push("on critical path");
  if (node.ghost) parts.push("outside scope");
  return `${parts.join(", ")}. Shows details.`;
}

/** A parent row's sub-issues as read out: how many, and whether they show. */
function describeChildren(row: TimelineRowModel): string {
  if (row.children === 0) return "";
  const n = `${row.children} ${row.children === 1 ? "sub-issue" : "sub-issues"}`;
  return row.expanded ? ` ${n} shown below; minus hides them.` : ` ${n} hidden; plus shows them.`;
}

/**
 * The keys a parent row takes to fold or unfold its sub-issues: - folds, + (or =, its unshifted
 * key) unfolds. Null for any other key, or a row with no sub-issues.
 */
export const parentKey = (key: string, children: number): "fold" | "unfold" | null => {
  if (children === 0) return null;
  if (key === "-") return "fold";
  return key === "+" || key === "=" ? "unfold" : null;
};

function describeEpic(node: GraphNode, epic: EpicSummary | "empty", critical: boolean): string {
  const onPath = critical ? ", on critical path" : "";
  if (epic === "empty") return `Epic ${node.key}, ${node.summary}, no child tickets in scope${onPath}. Shows details.`;
  return `Epic ${node.key}, ${node.summary}, ${epic.children} tickets, projected ${spanText(epic.projected)}, work ${spanText(epic.work)}${onPath}. Shows details.`;
}

function Bar({ span, start, scale, className }: { span: Span; start: Day; scale: Scale; className: string }): ReactElement | null {
  if (span.start >= span.end) return null; // an undated placeholder, not work to draw
  const left = xOf(start, span.start, scale);
  const width = Math.max(xOf(start, span.end, scale) - left, PX_PER_DAY[scale] / 2);
  return <div className={className} style={{ left, width }} />;
}

export const TimelineRow = memo(function TimelineRow({
  row,
  epic,
  foldedSpan,
  onExpand,
  rangeStart,
  scale,
  today,
  flags,
  selected,
  onSelect,
  onOpen,
  onHover,
  onTraverse,
  onRove,
  onFocusItem,
  tabbable,
}: {
  row: TimelineRowModel;
  /** Set for epics: a summary over their loaded children, or "empty" when none are loaded. */
  epic?: EpicSummary | "empty";
  /** Set on a collapsed parent: the envelope of the work folded into it, drawn behind its own bar. */
  foldedSpan?: Span;
  /** Shows (true) or hides a parent row's sub-issues. */
  onExpand: (uid: string, expanded: boolean) => void;
  rangeStart: Day;
  scale: Scale;
  today: Day;
  flags: RowFlags;
  /** Whether this row's issue is open in the details panel. */
  selected: boolean;
  /** Click / Enter: show details. */
  onSelect: (uid: string) => void;
  /** ⌘/Ctrl+click: open in Jira directly. */
  onOpen: (url: string) => void;
  onHover: (uid: string | null) => void;
  /** ←/→: follow blocking links to the next row; true when it moved. */
  onTraverse: (uid: string, move: Move) => boolean;
  /** ↑ ↓ Home End PgUp PgDn: move the timeline's Tab stop from this row; true when it moved. */
  onRove: (id: string, e: RoveEvent) => boolean;
  /** Focus landed here: it's the timeline's Tab stop now. */
  onFocusItem: (id: string) => void;
  /** Whether this row is the timeline's one Tab stop. */
  tabbable: boolean;
}) {
  const { node, entry } = row;
  useAnswerFocusRequest(node.uid);
  const p = entry.progress;
  const finish = p.state === "done" ? p.actual.end : p.forecast.end;
  const due = node.dates?.due;
  const pastDue = due !== undefined && finish > addDays(due, 1);
  const late = entry.varianceDays > 0;
  // Beside the bar, unless the due ◆ sits where the badge would go: then just past the ◆, so the
  // badge never covers the due date (and doesn't drift far from its bar for a distant one).
  const barEndX = xOf(rangeStart, entryEnd(entry), scale);
  const dueEndX = due === undefined ? undefined : xOf(rangeStart, addDays(due, 1), scale);
  const badgeLeft = (dueEndX !== undefined && dueEndX > barEndX && dueEndX - barEndX < BADGE_ROOM ? dueEndX : barEndX) + 6;

  return (
    <div
      className={`tl-row status-${node.statusCategory}${row.children > 0 ? " parent" : ""}${node.ghost ? " ghost" : ""}${flags.dimmed ? " dimmed" : ""}${flags.critical ? " critical" : ""}${row.folded ? " folded" : ""}${selected ? " selected" : ""}${flags.preview ? " traverse-target" : ""}`}
      style={{ top: row.y, "--tl-depth": row.depth }}
      role="button"
      aria-expanded={selected}
      aria-controls={selected ? ISSUE_DETAIL_ID : undefined}
      // A folded row (collapsed lane) is only kept for the fold animation: out of reach until shown.
      tabIndex={tabbable && !row.folded && !flags.stale ? 0 : -1}
      aria-hidden={row.folded || undefined}
      aria-label={`${
        epic
          ? describeEpic(node, epic, flags.critical)
          : `${describe(node, row, flags.critical)}${flags.missedReleases ? ` ${missesText(flags.missedReleases)}.` : ""}${flags.aging ? ` ${agingDescription(flags.aging)}.` : ""}`
      }${describeChildren(row)}`}
      aria-keyshortcuts={`ArrowLeft ArrowRight ArrowUp ArrowDown Home End PageUp PageDown${row.children > 0 ? " - +" : ""}`}
      data-tl-uid={node.uid}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey) onOpen(node.url);
        else onSelect(node.uid);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          if (e.metaKey || e.ctrlKey) onOpen(node.url);
          else onSelect(node.uid);
          return;
        }
        const fold = e.altKey || e.metaKey || e.ctrlKey ? null : parentKey(e.key, row.children);
        if (fold) {
          e.preventDefault();
          onExpand(node.uid, fold === "unfold");
          return;
        }
        // ←/→ follow links; ↑/↓ and the rest move through the timeline's rows and lanes in order.
        const move = MOVE_KEYS[e.key];
        const followsLink = move === "upstream" || move === "downstream";
        const mods = e.altKey || e.metaKey || e.ctrlKey || e.shiftKey;
        if (followsLink ? !mods && onTraverse(node.uid, move) : onRove(node.uid, e)) e.preventDefault();
      }}
      onMouseEnter={() => {
        onHover(node.uid);
      }}
      onMouseLeave={() => {
        onHover(null);
      }}
      onFocus={() => {
        onHover(node.uid);
        onFocusItem(node.uid);
      }}
      onBlur={() => {
        onHover(null);
      }}
    >
      {/* Two lines, like the cards: key and summary on top, status and badges below, so a busy row
          never pushes its badges into the chart or squeezes the summary away. */}
      <div className="tl-label">
        {row.children > 0 ? (
          // Not a button of its own: the row is one (Tab stop and all), and takes - and + instead.
          <span
            className="tl-fold"
            aria-hidden="true"
            data-expanded={row.expanded}
            title={row.expanded ? "Hide sub-issues (−)" : `Show ${row.children} ${row.children === 1 ? "sub-issue" : "sub-issues"} (+)`}
            onClick={(e) => {
              e.stopPropagation();
              onExpand(node.uid, !row.expanded);
            }}
          >
            <span className="sb-chevron" />
          </span>
        ) : (
          row.depth > 0 && <span className="tl-fold-spacer" aria-hidden="true" />
        )}
        <TypeIcon type={node.issueType} />
        <div className="tl-label-text">
          <div className="tl-label-title">
            <span className="card-key">{node.key}</span>
            <span className="tl-summary" title={node.summary}>
              {node.summary}
            </span>
          </div>
          <div className="tl-label-badges">
            <span className={`pill pill-${node.statusCategory}`}>{node.statusName}</span>
            {!row.expanded && (
              <span className="tl-fold-count" aria-hidden="true">
                +{row.children}
              </span>
            )}
            <CappedBadges
              badges={[
                // Set only while the critical-path highlight is on: the badge that answers it comes first.
                flags.critical && { key: "critical", label: "Critical", el: <CriticalTag /> },
                flags.missedReleases && {
                  key: "release",
                  label: missesText(flags.missedReleases),
                  el: (
                    <span className="tag-risk" title={missesText(flags.missedReleases)}>
                      Misses {flags.missedReleases[0]}
                      {flags.missedReleases.length > 1 && ` +${flags.missedReleases.length - 1}`}
                    </span>
                  ),
                },
                flags.ready && { key: "ready", label: "Ready", el: <ReadyTag /> },
                flags.aging && { key: "aging", label: agingDescription(flags.aging), el: <AgingBadge aging={flags.aging} /> },
                flags.change && { key: "change", label: CHANGE_LABEL[flags.change], el: <ChangeTag change={flags.change} /> },
              ]}
            />
          </div>
        </div>
        <TraverseHint direction={flags.preview ?? "activate"} />
      </div>
      {epic ? (
        <div className="tl-track">
          {epic === "empty" ? (
            <span className="tl-variance" style={{ left: 8 }}>
              no child tickets in scope
            </span>
          ) : (
            <>
              <Bar span={epic.projected} start={rangeStart} scale={scale} className="tl-bar tl-epic-projected" />
              <Bar span={epic.work} start={rangeStart} scale={scale} className="tl-bar tl-epic-work" />
              <span className="tl-variance" style={{ left: xOf(rangeStart, maxDay(epic.projected.end, epic.work.end), scale) + 6 }}>
                {epic.children} {epic.children === 1 ? "ticket" : "tickets"}
              </span>
            </>
          )}
        </div>
      ) : (
        <div className="tl-track">
          {foldedSpan && <Bar span={foldedSpan} start={rangeStart} scale={scale} className="tl-bar tl-folded-span" />}
          {node.ghost ? (
            <span className="tl-ghost-note">Outside scope · dates not loaded</span>
          ) : (
            <Bar span={entry.projected} start={rangeStart} scale={scale} className="tl-bar tl-projected" />
          )}
          {p.state === "done" && <Bar span={p.actual} start={rangeStart} scale={scale} className="tl-bar tl-actual" />}
          {p.state === "started" && (
            <>
              <Bar
                span={{ start: p.actualStart, end: maxEnd(p.actualStart, today) }}
                start={rangeStart}
                scale={scale}
                className="tl-bar tl-actual"
              />
              <Bar span={p.forecast} start={rangeStart} scale={scale} className="tl-bar tl-forecast" />
            </>
          )}
          {(p.state === "not-started" || p.state === "unknown") && !node.ghost && (
            <Bar span={p.forecast} start={rangeStart} scale={scale} className="tl-bar tl-forecast" />
          )}
          {due && (
            <span
              className={`tl-due${pastDue ? " past" : ""}`}
              style={{ left: xOf(rangeStart, due, scale) + PX_PER_DAY[scale] / 2 }}
              title={`Due ${fmtDay(due)}${pastDue ? " (forecast misses it)" : ""}`}
            >
              ◆
            </span>
          )}
          {!node.ghost && p.state !== "unknown" && (
            <span
              className={`tl-variance${late ? " late" : entry.varianceDays < 0 ? " early" : ""}`}
              style={{ left: badgeLeft }}
              title={VARIANCE_HINT}
            >
              {p.state === "done"
                ? p.startUnknown
                  ? "done, start unknown"
                  : `done, ${varianceLabel(entry.varianceDays)}`
                : varianceLabel(entry.varianceDays)}
            </span>
          )}
          {p.state === "unknown" && !node.ghost && (
            <span className="tl-variance" style={{ left: badgeLeft }}>
              {node.statusCategory === "done" ? "done, dates unknown" : "start unknown"}
            </span>
          )}
        </div>
      )}
    </div>
  );
});

/** The actual bar for a started issue runs through today (at least one day). */
const maxEnd = (start: Day, today: Day): Day => (addDays(today, 1) > start ? addDays(today, 1) : addDays(start, 1));
