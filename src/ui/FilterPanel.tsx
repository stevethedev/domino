import { useEffect, useId, useState, type ReactElement } from "react";
import type { ServerFilterValues } from "../data/filterValues";
import type { CountField, ValueCounts } from "../data/valueCounts";
import type { ValueCounter } from "../state/useValueCounts";
import type { GraphNode, StatusCategory } from "../graph/types";
import {
  hasIssueFilters,
  NO_ISSUE_FILTERS,
  NO_PRIORITY,
  passesIssueFilters,
  UNASSIGNED,
  type IssueFilters,
  type LinkFilters,
} from "../graph/visible";
import { isSortKey, orderText, SORT_INFO, SORT_KEYS, type SortBy, type SortGroup } from "../graph/sort";
import { isGroupBy, type Filters, type ViewOptions } from "./Canvas";
import { Icon } from "./Icon";
import { InfoTip } from "./InfoTip";
import { SORT_SELECT_ID } from "./SortChip";
import { useDetailsMenu } from "./useDetailsMenu";
import { useAnnounced } from "./Announcer";

const LINK_ROWS: { key: keyof LinkFilters; label: string; sample: string }[] = [
  { key: "blocks", label: "Blocks", sample: "solid" },
  { key: "relates", label: "Relates to", sample: "dashed" },
  { key: "duplicates", label: "Duplicates / clones", sample: "dotted" },
  { key: "crossSite", label: "Cross-site links ⇄", sample: "xsite" },
];

const CATEGORY_LABEL: Record<StatusCategory, string> = { todo: "To Do", inprogress: "In Progress", done: "Done", unknown: "Unknown" };
const CATEGORIES: readonly StatusCategory[] = ["todo", "inprogress", "done", "unknown"];

/** A menu value and how many tickets have it: null when the sites have it but none of the tickets counted do. */
type Option = [value: string, count: number | null];

/** Counting a menu's values on the whole query: asked for each time the menu opens. */
type Counting = Readonly<{ counts: ValueCounts | undefined; estimated: boolean; onOpen: (values: string[]) => void }>;

/** The options, then the values only the sites have (not counted), in the order given. */
const withValues = (options: readonly Option[], values: readonly string[]): Option[] => {
  const listed = new Set(options.map(([v]) => v));
  return [...options, ...values.filter((v) => !listed.has(v)).map((v): Option => [v, null])];
};

/** Values present in the loaded issues, most common first, with how many issues have each. */
function tally(nodes: readonly GraphNode[], valueOf: (n: GraphNode) => string): Option[] {
  const counts = new Map<string, number>();
  for (const n of nodes) counts.set(valueOf(n), (counts.get(valueOf(n)) ?? 0) + 1);
  return [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
}

/** The sites' count of a value where they gave one (its own entry only); else what the tickets searched have. */
export const shownCount = (counts: ValueCounts | undefined, value: string, searched: number | null): number | null =>
  (counts && Object.hasOwn(counts, value) ? counts[value] : undefined) ?? searched;

/** What a menu's counts are: the sites' for the whole query, where they gave one; else the tickets searched. */
export function countNote(counts: ValueCounts | undefined, values: readonly string[], estimated: boolean): string {
  if (!counts) return "Counting on the sites…";
  const counted = values.filter((v) => typeof counts[v] === "number").length;
  const wholeQuery = `${estimated ? "Estimated" : "Counted"} on the sites, for the whole query`;
  if (counted === values.length) return wholeQuery;
  return counted === 0
    ? "Counted from the tickets searched: the sites couldn't count these"
    : `${wholeQuery}, where they could; the rest from the tickets searched`;
}

/**
 * Priority options in the sites' own order, most severe first (by a name's highest rank on any
 * site), then any whose order didn't load by how common they are, then issues with no priority.
 */
export function byPriority(issues: readonly GraphNode[], more: ServerFilterValues["priorities"] = []): Option[] {
  const ranks = new Map<string, number>();
  const rank = (name: string, r: number): void => {
    ranks.set(name, Math.min(r, ranks.get(name) ?? Infinity));
  };
  for (const { priority: p } of issues) if (p?.rank !== undefined) rank(p.name, p.rank);
  for (const p of more) rank(p.name, p.rank);
  // Tiers: ranked by the sites, unranked, then no priority. `tally` already put each tier in count order.
  const tier = (name: string): number => (name === NO_PRIORITY ? 2 : ranks.has(name) ? 0 : 1);
  return withValues(
    tally(issues, (n) => n.priority?.name ?? NO_PRIORITY),
    more.map((p) => p.name),
  ).sort(([a], [b]) => tier(a) - tier(b) || (ranks.get(a) ?? 0) - (ranks.get(b) ?? 0));
}

/**
 * Status options in category order (to do, in progress, done, unknown), most common first within each.
 * A name two sites put in different categories goes under the earlier one.
 */
export function byStatus(issues: readonly GraphNode[], more: ServerFilterValues["statuses"] = []): Option[] {
  const rank = new Map<string, number>();
  const place = (name: string, category: StatusCategory): void => {
    rank.set(name, Math.min(CATEGORIES.indexOf(category), rank.get(name) ?? Infinity));
  };
  for (const n of issues) place(n.statusName, n.statusCategory);
  for (const s of more) place(s.name, s.category);
  // `tally` already put them in count order; a stable sort keeps it within each category.
  return withValues(
    tally(issues, (n) => n.statusName),
    more.map((s) => s.name),
  ).sort(([a], [b]) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0));
}

const toggled = <T,>(list: readonly T[], value: T): T[] => (list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);

/** A compact multi-select: a menu of checkboxes (checked = shown) for one issue field. */
function FilterMenu({
  label,
  options,
  hidden,
  onHidden,
  display = (v) => v,
  counting,
}: {
  label: string;
  options: readonly Option[];
  hidden: readonly string[];
  onHidden: (next: string[]) => void;
  display?: (value: string) => string;
  /** Counting the values on the whole query: asked for each time the menu opens. */
  counting?: Counting;
}): ReactElement {
  const [opened, setOpened] = useState(false);
  // A hidden value no ticket has (a load narrowed by it left them out) stays listed, so it can be shown again.
  const listed: readonly Option[] = [...options, ...hidden.filter((h) => !options.some(([v]) => v === h)).map((h): Option => [h, 0])];
  const hiddenHere = listed.filter(([v]) => hidden.includes(v)).length;
  // Esc and a click elsewhere close it, as the other menus do, so opening one closes the rest.
  const { ref, onKeyDown } = useDetailsMenu();
  // A counter that arrives (a new search), or values that do, while the menu is open are asked then;
  // the counter ignores an ask with nothing new.
  const onOpen = counting?.onOpen;
  useEffect(() => {
    if (onOpen && ref.current?.open) onOpen(listed.map(([v]) => v));
  });
  return (
    <details
      className="filter-menu"
      ref={ref}
      onKeyDown={onKeyDown}
      // One open at a time, keyboard included (outside clicks only cover the mouse): browsers
      // with exclusive <details> use the shared name; onToggle covers the rest.
      name="filter-menu"
      onToggle={(e) => {
        const menu = e.currentTarget;
        if (!menu.open) return;
        for (const other of document.querySelectorAll<HTMLDetailsElement>("details.filter-menu[open]"))
          if (other !== menu) other.open = false;
        // Every opening asks: the counter counts what's new, so a later search (or value) is counted too.
        counting?.onOpen(listed.map(([v]) => v));
        setOpened(true);
      }}
    >
      <summary>
        <span className="field-label">{label}</span>
        <span className={hiddenHere ? "filter-menu-state active" : "filter-menu-state"}>{hiddenHere ? `${hiddenHere} hidden` : "All"}</span>
        <Icon name="chevron-down" className="disclosure-caret" />
      </summary>
      <fieldset className="popover">
        <legend className="sr-only">{label} to show</legend>
        {counting && opened && (
          <p className="muted small filter-menu-note" role="status">
            {countNote(
              counting.counts,
              listed.map(([v]) => v),
              counting.estimated,
            )}
          </p>
        )}
        {listed.map(([value, searchedCount]) => {
          const count = shownCount(counting?.counts, value, searchedCount);
          return (
            <label key={value} className="check">
              <input
                type="checkbox"
                checked={!hidden.includes(value)}
                onChange={() => {
                  onHidden(toggled(hidden, value));
                }}
              />
              <span className="filter-menu-value">{display(value)}</span>
              {count === null ? (
                <span className="muted small" title="None of the tickets counted">
                  –
                </span>
              ) : (
                <span className="muted small">{count}</span>
              )}
            </label>
          );
        })}
      </fieldset>
    </details>
  );
}

const SORT_GROUPS: readonly SortGroup[] = ["Ticket", "Dates", "Impact", "Release"];

/**
 * Sort by: a key (grouped), and beside it the order in words ("Most severe first"), which
 * reverses it. The natural order is each view's own: dependencies in the Graph, start date in the Timeline.
 */
function SortField({ sort, onSort }: { sort: SortBy; onSort: (next: SortBy) => void }): ReactElement {
  const order = orderText(sort);
  const tipId = useId();
  return (
    <div className="field sort-by has-tip">
      <div className="field">
        <span className="label-with-tip">
          <label htmlFor={SORT_SELECT_ID}>Sort by</label>
          <InfoTip id={tipId} label="Sort by" inline>
            Natural order is each view&apos;s own: by dependencies in the Graph, by start date in the Timeline.
          </InfoTip>
        </span>
        <select
          id={SORT_SELECT_ID}
          value={sort.key}
          aria-describedby={tipId}
          onChange={(e) => {
            if (isSortKey(e.target.value)) onSort({ key: e.target.value, reversed: false });
          }}
        >
          <option value="natural">Natural order</option>
          {SORT_GROUPS.map((group) => (
            <optgroup key={group} label={group}>
              {SORT_KEYS.flatMap((key) =>
                key !== "natural" && SORT_INFO[key].group === group
                  ? [
                      <option key={key} value={key}>
                        {SORT_INFO[key].label}
                      </option>,
                    ]
                  : [],
              )}
            </optgroup>
          ))}
        </select>
      </div>
      {sort.key !== "natural" && (
        <button
          type="button"
          className="link-btn sort-order"
          aria-label={`Order: ${order}. Reverses it.`}
          title="Reverse the order"
          onClick={() => {
            onSort({ ...sort, reversed: !sort.reversed });
          }}
        >
          {order} <span aria-hidden="true">⇅</span>
        </button>
      )}
    </div>
  );
}

export function FilterPanel({
  filters,
  onFilters,
  view,
  onView,
  epicFolds,
  issues,
  impliedLinks,
  loadedWithFilters,
  serverValues,
  valueCounter,
}: {
  filters: Filters;
  onFilters: (f: Filters) => void;
  view: ViewOptions;
  onView: (v: ViewOptions) => void;
  /** While grouped by epic: how many epic lanes there are and are folded, and folding them all. */
  epicFolds?: Readonly<{ total: number; folded: number; onFoldAll: (fold: boolean) => void }>;
  /** Loaded (non-ghost) issues: the filter options and counts come from these. */
  issues: readonly GraphNode[];
  /** How many drawn blocking links a longer chain implies (hidden when the switch is on). */
  impliedLinks: number;
  /** Set when the query was loaded with filters: what they hid then wasn't loaded, and showing it takes a load without them. */
  loadedWithFilters?: Readonly<{ onLoadAll: () => void }>;
  /** Set when `issues` are only the first tickets of a search cut short: the values the sites list, to offer the rest. */
  serverValues?: ServerFilterValues;
  /** Set alongside `serverValues`: counts a filter's values on the whole query. */
  valueCounter?: ValueCounter;
}): ReactElement {
  const f = filters.issues;
  const setIssues = (patch: Partial<IssueFilters>): void => {
    onFilters({ ...filters, issues: { ...f, ...patch } });
  };
  const byCategory = new Map(tally(issues, (n) => n.statusCategory));
  // Only categories something is in (or that are already hidden, so they can be shown again).
  const serverCategories = new Set(serverValues?.categories);
  const categories = CATEGORIES.filter((c) => byCategory.has(c) || serverCategories.has(c) || f.hiddenCategories.includes(c));
  const shown = issues.filter((n) => passesIssueFilters(n, f)).length;
  // The category pills are always in view, so theirs are counted on the sites straight away.
  const categoryKey = categories.join("|");
  useEffect(() => {
    if (categoryKey) valueCounter?.request("category", categoryKey.split("|"));
  }, [valueCounter, categoryKey]);
  const categoryCounts = valueCounter?.countsOf("category");
  const counting = (field: CountField): Counting | undefined =>
    valueCounter && {
      counts: valueCounter.countsOf(field),
      estimated: valueCounter.estimated,
      onOpen: (values) => {
        valueCounter.request(field, values);
      },
    };
  const impliedTipId = useId();
  const shownCount = useAnnounced<HTMLSpanElement>();
  return (
    <>
      <h3 className="subhead">Tickets</h3>
      {loadedWithFilters && (
        <p className="hint">
          Loaded with filters: the tickets they hid then aren&apos;t loaded, so showing a value again won&apos;t bring them back.{" "}
          <button type="button" className="link-btn" onClick={loadedWithFilters.onLoadAll}>
            Load the whole query
          </button>
        </p>
      )}
      {serverValues && (
        <p className="hint">
          Counted from the {issues.length} tickets searched{valueCounter ? ", until a menu's values are counted on the sites" : ""}. Values
          marked – are on the sites, but none of those tickets have them.
        </p>
      )}
      <div className="status-toggles" role="group" aria-label="Statuses to show">
        {categories.map((c) => (
          <button
            key={c}
            type="button"
            className={`status-toggle pill-${c}`}
            aria-pressed={!f.hiddenCategories.includes(c)}
            onClick={() => {
              setIssues({ hiddenCategories: toggled(f.hiddenCategories, c) });
            }}
          >
            {CATEGORY_LABEL[c]}{" "}
            <span className="status-toggle-count">{categoryCounts?.[c] ?? byCategory.get(c) ?? (serverCategories.has(c) ? "–" : 0)}</span>
          </button>
        ))}
      </div>
      <FilterMenu
        label="Status"
        counting={counting("status")}
        options={byStatus(issues, serverValues?.statuses)}
        hidden={f.hiddenStatuses}
        onHidden={(hiddenStatuses) => {
          setIssues({ hiddenStatuses });
        }}
      />
      <FilterMenu
        label="Type"
        counting={counting("type")}
        options={withValues(
          tally(issues, (n) => n.issueType),
          serverValues?.types ?? [],
        )}
        hidden={f.hiddenTypes}
        onHidden={(hiddenTypes) => {
          setIssues({ hiddenTypes });
        }}
      />
      <FilterMenu
        label="Assignee"
        counting={counting("assignee")}
        options={tally(issues, (n) => n.assigneeName ?? UNASSIGNED)}
        hidden={f.hiddenAssignees}
        onHidden={(hiddenAssignees) => {
          setIssues({ hiddenAssignees });
        }}
        display={(v) => (v === UNASSIGNED ? "Unassigned" : v)}
      />
      <FilterMenu
        label="Priority"
        counting={counting("priority")}
        options={byPriority(issues, serverValues?.priorities)}
        hidden={f.hiddenPriorities}
        onHidden={(hiddenPriorities) => {
          setIssues({ hiddenPriorities });
        }}
        display={(v) => (v === NO_PRIORITY ? "No priority" : v)}
      />
      {hasIssueFilters(f) && (
        <p className="hint">
          <span ref={shownCount}>
            Showing {shown} of {issues.length} tickets
          </span>{" "}
          ·{" "}
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              onFilters({ ...filters, issues: NO_ISSUE_FILTERS });
              // This button goes away with the filters: keep focus in the panel, on the first filter.
              document.querySelector<HTMLElement>('[aria-label="Statuses to show"] button')?.focus();
            }}
          >
            Clear filters
          </button>
        </p>
      )}
      <h3 className="subhead">Links</h3>
      {LINK_ROWS.map((r) => (
        <label key={r.key} className="check">
          <input
            type="checkbox"
            checked={filters[r.key]}
            onChange={(e) => {
              onFilters({ ...filters, [r.key]: e.target.checked });
            }}
          />
          <span className={`legend legend-${r.sample}`} aria-hidden="true" />
          {r.label}
        </label>
      ))}
      <div className="check-with-tip has-tip">
        <label className="check">
          <input
            type="checkbox"
            role="switch"
            checked={filters.hideImplied}
            aria-describedby={impliedTipId}
            onChange={(e) => {
              onFilters({ ...filters, hideImplied: e.target.checked });
            }}
          />
          Hide implied links
          {impliedLinks > 0 && <span className="muted small"> · {impliedLinks}</span>}
        </label>
        <InfoTip id={impliedTipId} label="Hide implied links" inline>
          A→C is implied when A→B→C is drawn. It shows again if B is hidden.
        </InfoTip>
      </div>
      <h3 className="subhead">Layout</h3>
      <label className="field group-by">
        <span>Group by</span>
        <select
          value={view.groupBy}
          onChange={(e) => {
            if (isGroupBy(e.target.value)) onView({ ...view, groupBy: e.target.value });
          }}
        >
          <option value="none">None</option>
          <option value="site">Site</option>
          <option value="epic">Epic</option>
          <option value="assignee">Assignee</option>
          <option value="release">Release / milestone</option>
        </select>
      </label>
      <SortField
        sort={view.sort}
        onSort={(sort) => {
          onView({ ...view, sort });
        }}
      />
      {epicFolds && (
        <div className="epic-folds">
          <p className="hint">
            Collapse an epic&apos;s lane to fold it into one summary card, with its links combined. {epicFolds.folded} of {epicFolds.total}{" "}
            folded.
          </p>
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              epicFolds.onFoldAll(epicFolds.folded < epicFolds.total);
            }}
          >
            {epicFolds.folded < epicFolds.total ? "Collapse all epics" : "Expand all epics"}
          </button>
        </div>
      )}
    </>
  );
}
