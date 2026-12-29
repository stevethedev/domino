import { ReactFlowProvider } from "@xyflow/react";
import { prefersReducedMotion } from "./lib/motion";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { limitsOf, type SiteConfig } from "./config/types";
import { buildGraph } from "./graph/buildGraph";
import { hiddenAssigneeAccounts } from "./data/assigneeLookup";
import { assigneeAccountsOf } from "./data/narrowQuery";
import { useServerFilterValues } from "./state/useServerFilterValues";
import { useValueCounts } from "./state/useValueCounts";
import { collapseAll, summaryUid } from "./graph/collapse";
import { unfoldedToShow } from "./graph/hierarchy";
import { hasChanges } from "./graph/changes";
import { computeInsights, isHighlightScope, type Highlight, type HighlightScope, type Insights } from "./graph/insights";
import { myIssues } from "./graph/mine";
import type { GraphNode } from "./graph/types";
import { lastDayOf, releaseStatuses } from "./graph/releases";
import { linkPreview, step, type LinkPreview, type Move, type Trail, type TraverseLayout } from "./graph/traverse";
import { hasIssueFilters, NO_ISSUE_FILTERS, passesIssueFilters, visibleSubgraph } from "./graph/visible";
import { configStore, jiraSource, notify, openExternal, ticketCache } from "./platform";
import { DEFAULT_REFRESH_MINUTES, parseRefreshMinutes, REFRESH_MINUTES_KEY } from "./state/refresh";
import { useAutoRefresh } from "./state/useAutoRefresh";
import { useDomino } from "./state/useDomino";
import { loadViewOf, scopeLabel, type LoadView } from "./state/loadView";
import { failureText, otherScopeFailureText } from "./state/refresh";
import { useMyself } from "./state/useMyself";
import { useUnblockedNotifications } from "./state/useUnblockedNotifications";
import { DEFAULT_ESTIMATE_SETTINGS, ESTIMATE_SETTINGS_KEY, parseEstimateSettings } from "./state/estimateSettings";
import { oneOf, usePersistentState } from "./state/storage";
import { NATURAL_SORT, parseSortBy, ticketComparator } from "./graph/sort";
import {
  mergeViews,
  parseSavedViews,
  SAVED_VIEWS_KEY,
  upsertView,
  viewNotice,
  uidOnSites,
  viewSites,
  withParentFolds,
  type EpicFolds,
  type SavedView,
} from "./state/savedViews";
import { saveGitHubQuery, saveQuery, selectedSitesOf } from "./state/useDomino";
import { scopeKeyOf } from "./state/scopeKey";
import { useChanges } from "./state/useChanges";
import { useStatusHistory } from "./state/useStatusHistory";
import { useForecast } from "./state/useForecast";
import { useAppUpdate } from "./state/useAppUpdate";
import { descriptionSourceKey, useDescription } from "./state/useDescription";
import { epicLaneId, foldedEpicUids, withEpicFolds } from "./graph/layout";
import { Canvas, lanesFor, useFocusNode, type Filters, type ViewOptions } from "./ui/Canvas";
import { ChangesPanel } from "./ui/ChangesPanel";
import { EmptySearchBanner, emptyScopedSearches } from "./ui/EmptySearchBanner";
import { Banner, BannerArea } from "./ui/BannerArea";
import { ErrorBanner } from "./ui/ErrorBanner";
import { FilterPanel } from "./ui/FilterPanel";
import { FinishFirst } from "./ui/InsightsBar";
import { ReleasesPanel } from "./ui/ReleasesPanel";
import { UpdateBanner } from "./ui/UpdateBanner";
import { BrandMark } from "./ui/BrandMark";
import { ISSUE_DETAIL_ID, TypeKey } from "./ui/IssueCard";
import { IssueDetail, type IssueDetailData } from "./ui/IssueDetail";
import { ConfigProblemBanner } from "./ui/ConfigProblemBanner";
import { isCutShort, narrowingOf, noSitesShown, overCapHeadline, type Narrowing } from "./ui/canvasMessage";
import { Toast, type ToastMessage } from "./ui/Toast";
import { focusFirst } from "./ui/focusFirst";
import { FocusRequestContext, focusRequest, type FocusRequest } from "./ui/focusRequest";
import { useFocusReturn } from "./ui/useFocusReturn";
import { LiveRegions, useAnnounced } from "./ui/Announcer";
import { viewItemOf, viewTabStop } from "./ui/viewItems";
import { TimelineLegend } from "./ui/timeline/TimelineLegend";
import { focusTimelineRow } from "./ui/timeline/focusItem";
import { Glance } from "./ui/Glance";
import { SidebarSection } from "./ui/SidebarSection";
import { QuickFind } from "./ui/QuickFind";
import { Freshness, RefreshButton } from "./ui/Refresh";
import { LoadingMessage, LoadPill, useDelayed, useInert } from "./ui/LoadStatus";
import { ScopeInputs } from "./ui/ScopeInputs";
import { SavedViewsMenu } from "./ui/SavedViewsMenu";
import { SiteSelector } from "./ui/SiteSelector";
import { FOLD_MS, foldedRows, laneParents, localToday, withFoldedEnds } from "./ui/timeline/timelineLayout";
import { isViewMode, ViewToggle, type ViewMode } from "./ui/ViewToggle";
import { screenLayout } from "./ui/traverseLayout";
import { typesText } from "./ui/typesText";
import { WarningsPanel } from "./ui/WarningsPanel";
import { Icon } from "./ui/Icon";

// Split out of the startup bundle: the timeline loads on first switch to it, Settings on first open.
const Timeline = lazy(() => import("./ui/timeline/Timeline").then((m) => ({ default: m.Timeline })));
const SettingsDialog = lazy(() => import("./ui/Settings/SettingsDialog").then((m) => ({ default: m.SettingsDialog })));

const DEFAULT_FILTERS: Filters = {
  blocks: true,
  relates: false,
  duplicates: false,
  crossSite: true,
  issues: NO_ISSUE_FILTERS,
  hideImplied: true,
};
const DEFAULT_VIEW: Omit<ViewOptions, "sort"> = { groupBy: "none", highlight: "none", highlightScope: "all" };
const SORT_KEY = "domino.sortBy";
const NO_FOLDED_EPICS: ReadonlySet<string> = new Set();
const NO_NODES: readonly GraphNode[] = [];
/** How long focus waits for an issue to be drawn (see `focusWhenDrawn`) before giving up. */
const FOCUS_GIVE_UP_MS = 2000;
const parseViewMode = oneOf(isViewMode);
const GLANCE_SCOPE_KEY = "domino.glanceScope";
const NOTIFY_UNBLOCKED_KEY = "domino.notifyUnblocked";
const AUTO_UPDATE_CHECK_KEY = "domino.autoUpdateCheck";
const parseBool = (raw: unknown): boolean | undefined => (typeof raw === "boolean" ? raw : undefined);
const parseGlanceScope = oneOf(isHighlightScope);

const COLLAPSED_LANES_KEY = "domino.timeline.collapsedLanes";
/** Remembered collapsed lanes; capped so ids from long-gone scopes don't pile up. */
const MAX_COLLAPSED_LANES = 200;
const parseLaneIds = (raw: unknown): string[] | undefined =>
  Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string").slice(-MAX_COLLAPSED_LANES) : undefined;

const COLLAPSED_PARENTS_KEY = "domino.collapsedParents";
/** Remembered folded parents (both views); capped like collapsed lanes. */
const MAX_COLLAPSED_PARENTS = 200;
const parseParentUids = (raw: unknown): string[] | undefined =>
  Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string").slice(-MAX_COLLAPSED_PARENTS) : undefined;

/** `g` / `t` switch between Graph and Timeline when focus isn't somewhere you type. */
function useViewHotkeys(setViewMode: (m: ViewMode) => void): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      // Not while typing; a radio or checkbox is fine (the view switch's radios announce g / t).
      if (e.target instanceof HTMLElement && typesText(e.target)) return;
      // Not behind an open dialog or from a menu: the view would change out of sight.
      // (Release notes in the update banner are a <details> too, but not a menu.)
      if (e.target instanceof Element && e.target.closest("dialog[open], details[open]:not(.update-notes)")) return;
      if (e.key === "g") setViewMode("graph");
      if (e.key === "t") setViewMode("timeline");
    };
    window.addEventListener("keydown", onKey);
    return (): void => {
      window.removeEventListener("keydown", onKey);
    };
  }, [setViewMode]);
}

export function App(): ReactElement {
  return (
    <ReactFlowProvider>
      <Shell />
    </ReactFlowProvider>
  );
}

/** About how many tickets a site's search matches (the query editor's live count). */
const NO_SITES: readonly SiteConfig[] = [];
const countQuery = (siteId: string, query: string): Promise<number> => jiraSource.countByJql(siteId, query);

function Shell(): ReactElement {
  const domino = useDomino(configStore, jiraSource, ticketCache);
  const [filters, setFilters] = useState(DEFAULT_FILTERS);
  // The sort is remembered between launches (the rest of the view only through saved views).
  const [viewRest, setViewRest] = useState(DEFAULT_VIEW);
  const [sort, setSort] = usePersistentState(SORT_KEY, parseSortBy, NATURAL_SORT);
  const view = useMemo<ViewOptions>(() => ({ ...viewRest, sort }), [viewRest, sort]);
  const clearSort = (): void => {
    setSort(NATURAL_SORT);
  };
  const setView = (next: ViewOptions): void => {
    const { sort: nextSort, ...rest } = next;
    setViewRest(rest);
    setSort(nextSort);
  };
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const dismissToast = useCallback((): void => {
    setToast(null);
  }, []);
  // Settings is code-split: mount it on first open, then keep it mounted like before.
  const [settingsEverOpened, setSettingsEverOpened] = useState(false);
  useEffect(() => {
    if (settingsOpen) setSettingsEverOpened(true);
  }, [settingsOpen]);
  const [viewMode, setViewMode] = usePersistentState<ViewMode>("domino.view", parseViewMode, "graph");
  const focusGraphNode = useFocusNode();
  const [collapsedLaneIds, setCollapsedLaneIds] = usePersistentState(COLLAPSED_LANES_KEY, parseLaneIds, []);
  const collapsedLanes = useMemo<ReadonlySet<string>>(() => new Set(collapsedLaneIds), [collapsedLaneIds]);
  const setCollapsedLanes = (next: ReadonlySet<string>): void => {
    setCollapsedLaneIds([...next].slice(-MAX_COLLAPSED_LANES));
  };
  // Parents folded over their sub-issues: one set for both views (a folded row is a folded card).
  const [collapsedParentUids, setCollapsedParentUids] = usePersistentState(COLLAPSED_PARENTS_KEY, parseParentUids, []);
  const collapsedParents = useMemo<ReadonlySet<string>>(() => new Set(collapsedParentUids), [collapsedParentUids]);
  const setCollapsedParents = useCallback(
    (next: ReadonlySet<string>): void => {
      setCollapsedParentUids([...next].slice(-MAX_COLLAPSED_PARENTS));
    },
    [setCollapsedParentUids],
  );
  const [refreshMinutes, setRefreshMinutes] = usePersistentState(REFRESH_MINUTES_KEY, parseRefreshMinutes, DEFAULT_REFRESH_MINUTES);
  // Paced from the last attempt too: after a failed update the next one isn't due right away.
  const { lastUpdated, lastAttempt } = domino.background;
  useAutoRefresh(
    domino.refresh,
    refreshMinutes * 60_000,
    lastUpdated === null && lastAttempt === null ? null : Math.max(lastUpdated ?? 0, lastAttempt ?? 0),
  );
  const [notifyUnblocked, setNotifyUnblocked] = usePersistentState(NOTIFY_UNBLOCKED_KEY, parseBool, false);
  const [autoUpdateCheck, setAutoUpdateCheck] = usePersistentState(AUTO_UPDATE_CHECK_KEY, parseBool, true);
  // Dev builds don't check on their own (Check now still works).
  const updates = useAppUpdate(autoUpdateCheck && !import.meta.env.DEV);
  const { config, load, graph } = domino;
  // "Since you last looked" is tracked per scope: the selected sites plus the query or mode.
  const scopeKey = useMemo(
    () => (domino.selectedSites.length ? scopeKeyOf(domino.selectedSites, domino.scope) : null),
    [domino.selectedSites, domino.scope],
  );
  // What's on screen: this scope (possibly cached, updating), the previous one while loading, or nothing.
  const loadView = loadViewOf(load, scopeKey);
  const shownScopeKey = loadView.shown?.scopeKey ?? null;
  // The previous scope's tickets, kept while a new scope loads: faded, and out of reach of
  // pointer, keyboard and screen reader (inert, plus explicit fallbacks where it's unsupported).
  const stale = loadView.stale;
  const inertWhileStale = useInert(stale);
  const shownAges = Object.values(loadView.shown?.ages ?? {});
  const shownAt = shownAges.length > 0 ? Math.min(...shownAges) : null;
  // Status history feeds aging in both views and the Timeline; one bulk request per site per load,
  // made once the load is done (not for cached tickets about to be replaced).
  const history = useStatusHistory(jiraSource, graph, load.status !== "loading", shownScopeKey);
  const [estimates, setEstimates] = usePersistentState(ESTIMATE_SETTINGS_KEY, parseEstimateSettings, DEFAULT_ESTIMATE_SETTINGS);
  // The schedule forecast (shared with the timeline) says which releases' work runs late.
  const forecast = useForecast(graph, history, estimates);
  const releases = useMemo(() => releaseStatuses(graph, forecast.timeline), [graph, forecast.timeline]);
  const atRiskCount = new Set(releases.flatMap((s) => s.atRisk)).size;
  const baseInsights = useMemo(
    () =>
      computeInsights(
        graph,
        history.status === "done"
          ? { history: history.history, today: localToday(), daysPerPoint: estimates.daysPerPoint, defaultDays: estimates.defaultDays }
          : undefined,
      ),
    [graph, history, estimates.daysPerPoint, estimates.defaultDays],
  );
  const loaded = loadView.shown?.result.kind === "ok";
  // Only compare once the tickets shown belong to the current scope (not the previous one mid-switch).
  const loadedThisScope = loaded && loadView.mode === "current";
  const { changes, markSeen } = useChanges(scopeKey, graph, baseInsights, loadedThisScope, history.status === "done");
  const myself = useMyself(jiraSource, domino.selectedSites, config?.backend ?? "none", domino.background.lastUpdated);
  const mine = useMemo(() => myIssues(graph.nodes, myself.me), [graph.nodes, myself.me]);
  const insights = useMemo<Insights>(
    () => ({ ...baseInsights, changed: changes?.byIssue ?? new Map(), mine }),
    [baseInsights, changes, mine],
  );
  // "Changed" with nothing changed to show (another scope, nothing new) would dim every card with
  // no pressed control left to undo it, so it counts as off until there are changes again.
  const shownView = useMemo(
    () => (view.highlight === "changed" && !changes?.byIssue.size ? { ...view, highlight: "none" as const } : view),
    [view, changes],
  );
  // Only loads confirmed this session: cached tickets from days ago mustn't announce old unblocks.
  const confirmedScopeKey = load.status === "done" && load.origin === "network" ? load.scopeKey : null;
  useUnblockedNotifications(notifyUnblocked, confirmedScopeKey, graph, insights.blocked, mine.assigned, notify);
  /** Highlight from a tile group: `scope` says whose issues it covers. Clicking the active tile again clears it. */
  const highlightFor = (scope: HighlightScope): Highlight => (view.highlightScope === scope ? view.highlight : "none");
  const setHighlight =
    (scope: HighlightScope) =>
    (highlight: Highlight): void => {
      setView({ ...view, highlight, highlightScope: highlight === "none" ? "all" : scope });
    };
  /** Whose issues "At a glance" counts; remembered per viewer. */
  const [glanceScope, setGlanceScope] = usePersistentState<HighlightScope>(GLANCE_SCOPE_KEY, parseGlanceScope, "all");

  const [savedViews, setSavedViews] = usePersistentState<SavedView[]>(SAVED_VIEWS_KEY, parseSavedViews, []);
  const currentView = (name: string): SavedView => {
    const epicFolds = currentEpicFolds();
    return {
      name,
      siteIds: domino.selected,
      scope: domino.scope,
      filters,
      view,
      mode: viewMode,
      ...(epicFolds === undefined ? {} : { epicFolds }),
      parentFolds: [...collapsedParents].filter((uid) => uidOnSites(uid, domino.selected)),
    };
  };
  const applyView = (v: SavedView): void => {
    applyEpicFolds(v);
    if (v.parentFolds) setCollapsedParents(withParentFolds(collapsedParents, v));
    // A view shared by someone with other sites: use the sites this config has, keep the current
    // selection (and scope) when it has none of them, and say what couldn't be applied.
    const sites = viewSites(v, config?.sites ?? []);
    if (sites.scopeUsable && sites.siteIds.length > 0) {
      if (v.scope.mode === "jql") {
        saveQuery(v.scope.jql);
        saveGitHubQuery(v.scope.github ?? ""); // a view without one has an empty GitHub search
      }
      domino.applyScope(v.scope, sites.siteIds);
    }
    const notice = viewNotice(v.name, v.siteIds.length, sites);
    setToast(notice === null ? null : { text: notice });
    setFilters(v.filters);
    setView(v.view);
    // Show the tile group the view's highlight belongs to, so its tile is pressed and can clear it.
    if (v.view.highlight !== "none" && v.view.highlight !== "changed") setGlanceScope(v.view.highlightScope);
    setViewMode(v.mode);
  };
  const nodesByUid = useMemo(() => new Map(graph.nodes.map((n) => [n.uid, n])), [graph]);
  const loadedIssues = useMemo(() => graph.nodes.filter((n) => !n.ghost), [graph]);
  // A query over the cap: the tickets its search found, so the filters can count them and narrow the load.
  const overCap = domino.load.status === "done" && domino.load.result.kind === "overCap" ? domino.load.result : null;
  const overviewIssues = useMemo(
    () =>
      overCap?.overview && domino.config
        ? buildGraph({ sites: domino.config.sites, data: overCap.overview }).nodes.filter((n) => !n.ghost)
        : undefined,
    [overCap, domino.config],
  );
  // A search cut short counted only its first tickets: the sites list the values the rest may have.
  const cutShort = useMemo(
    () =>
      overCap && isCutShort(overCap) && overCap.overview && overviewIssues
        ? { nodes: overviewIssues, data: overCap.overview, searches: overCap.searches }
        : undefined,
    [overCap, overviewIssues],
  );
  const serverValues = useServerFilterValues(jiraSource, cutShort, domino.config?.sites ?? NO_SITES);
  // Each assignee's Jira account ids (on the tickets searched, or listed as assignable), so the sites can count tickets by assignee too.
  const countAccounts = useMemo(
    () =>
      cutShort
        ? assigneeAccountsOf(
            cutShort.nodes,
            [...new Set([...cutShort.nodes.flatMap((n) => n.assigneeName ?? []), ...(serverValues?.assignees ?? [])])],
            domino.config?.sites ?? NO_SITES,
            serverValues?.assigneeAccounts,
          )
        : {},
    [cutShort, domino.config, serverValues],
  );
  // Counting waits for the values the sites list: a menu counts once per search, so values that
  // came in later would go uncounted. And nothing counts on the sites when a site's search failed:
  // its tickets aren't among the searches, so their sums would miss them while saying they're for
  // the whole query.
  const valueCounter = useValueCounts(
    jiraSource,
    serverValues && cutShort && !overCap?.uncounted ? overCap?.searches : undefined,
    domino.config?.sites ?? NO_SITES,
    countAccounts,
    cutShort?.nodes ?? NO_NODES,
  );
  const narrowing = overCap
    ? narrowingOf(overCap, overviewIssues, filters.issues, limitsOf(domino.config ?? {}).maxTickets)
    : ({ kind: "none" } as const);
  const queryScope = domino.scope.mode === "jql" ? domino.scope : null;
  const narrowingLookup = useRef(0);
  const [lookingUpHidden, setLookingUpHidden] = useState(false);
  // A new query, saved view, site selection or filter makes a pending lookup's scope stale.
  useEffect(() => {
    narrowingLookup.current++;
    setLookingUpHidden(false);
  }, [domino.scope, domino.selected, filters.issues]);
  // Both buttons go away as the load starts: keep focus in reach on the Display section's toggle,
  // which stays while the filters' own buttons (made from the tickets shown) can go with the tickets.
  const focusDisplayToggle = (): void => {
    document.querySelector<HTMLElement>('[data-section="display"] .sb-toggle')?.focus();
  };
  const loadNarrowed = (): void => {
    if (!queryScope || lookingUpHidden) return;
    const sites = domino.config?.sites ?? [];
    const narrow = filters.issues;
    // The account ids behind the hidden assignees, from every ticket seen and looked up on each Jira
    // site, so the sites can leave their tickets out too.
    const tickets = [...(overviewIssues ?? []), ...loadedIssues];
    const seen = assigneeAccountsOf(tickets, narrow.hiddenAssignees, sites);
    const lookup = ++narrowingLookup.current;
    setLookingUpHidden(true);
    const clicked = document.activeElement;
    void hiddenAssigneeAccounts(jiraSource, sites, domino.selected, narrow.hiddenAssignees, seen, queryScope.narrowAccounts, tickets)
      // A lookup that fails settles nothing: the ids seen, and those saved, still go.
      .catch(() => assigneeAccountsOf(tickets, narrow.hiddenAssignees, sites, queryScope.narrowAccounts))
      .then((accounts) => {
        if (lookup !== narrowingLookup.current) return; // asked again, or the scope changed, since
        setLookingUpHidden(false);
        const { narrowAccounts: _old, ...base } = queryScope;
        domino.applyScope({ ...base, narrow, ...(Object.keys(accounts).length ? { narrowAccounts: accounts } : {}) });
        // Unless the lookup gave the user time to move on: their focus stays where they put it.
        if (document.activeElement === clicked) focusDisplayToggle();
      });
  };
  const loadedNarrowed = queryScope?.narrow && hasIssueFilters(queryScope.narrow) ? queryScope : null;
  const loadUnnarrowed = (): void => {
    if (!loadedNarrowed) return;
    domino.applyScope({ mode: "jql", jql: loadedNarrowed.jql, ...(loadedNarrowed.github ? { github: loadedNarrowed.github } : {}) });
    focusDisplayToggle();
  };
  // Ghosts too: they show a type letter as well.
  const issueTypes = useMemo(() => graph.nodes.map((n) => n.issueType), [graph]);
  /** Issues the filters leave on screen (implied-link hiding never removes an issue). */
  const drawnUids = useMemo(
    () => new Set(visibleSubgraph(graph, { ...filters, hideImplied: false }).nodes.map((n) => n.uid)),
    [graph, filters],
  );
  /** Issues clearing the issue filters would put on screen (link filters can still hide a ghost). */
  const revealableUids = useMemo(
    () => new Set(visibleSubgraph(graph, { ...filters, issues: NO_ISSUE_FILTERS, hideImplied: false }).nodes.map((n) => n.uid)),
    [graph, filters],
  );
  const hiddenIssueCount = useMemo(
    () => loadedIssues.filter((n) => !passesIssueFilters(n, filters.issues)).length,
    [loadedIssues, filters.issues],
  );
  // Grouped by epic, a collapsed epic lane folds into the epic's summary card in the Graph (the
  // Timeline folds the same lanes to their header), so both views share one set of folds.
  const foldedEpics = useMemo(
    () => (view.groupBy === "epic" ? foldedEpicUids(collapsedLanes) : NO_FOLDED_EPICS),
    [view.groupBy, collapsedLanes],
  );
  const epicUids = useMemo(() => new Set(graph.nodes.flatMap((n) => (!n.ghost && n.epic ? [n.epic.uid] : []))), [graph.nodes]);
  const epicLaneIds = useMemo(() => new Set([...epicUids].map(epicLaneId)), [epicUids]);
  /** What a saved view records about folds: only while grouped by epic, and "all" when every epic is folded. */
  const currentEpicFolds = (): EpicFolds | undefined => {
    if (view.groupBy !== "epic" || epicUids.size === 0) return undefined;
    const folded = [...epicUids].filter((uid) => foldedEpics.has(uid));
    return folded.length === epicUids.size ? "all" : folded;
  };
  // Folding "all" epics needs the view's scope loaded (that's when its epics are known): remember
  // which scope to fold, and fold once it's the loaded one (right away if it already is). The lanes
  // it reads are the current ones at that moment, so other folds are kept.
  const [foldAllOnLoad, setFoldAllOnLoad] = useState<string | null>(null);
  const applyEpicFolds = (v: SavedView): void => {
    if (v.epicFolds === "all") {
      // The same key the load will carry (the Views menu only shows once config has loaded).
      setFoldAllOnLoad(scopeKeyOf(selectedSitesOf(config?.sites ?? [], v.siteIds), v.scope));
    } else if (v.epicFolds) {
      setFoldAllOnLoad(null);
      setCollapsedLanes(withEpicFolds(collapsedLanes, v.epicFolds));
    }
  };
  useEffect(() => {
    if (foldAllOnLoad === null) return;
    // Moved on to another scope before this one loaded: drop the fold, or it would fire whenever
    // the scope comes back. (The requested scope, not the loaded one, which lags behind.)
    if (scopeKey !== foldAllOnLoad) {
      setFoldAllOnLoad(null);
    } else if (loadedThisScope && scopeKey === foldAllOnLoad) {
      setFoldAllOnLoad(null);
      setCollapsedLanes(withEpicFolds(collapsedLanes, epicUids));
    }
  }, [foldAllOnLoad, scopeKey, loadedThisScope, epicUids]);
  const toggleLane = (laneId: string): void => {
    const next = new Set(collapsedLanes);
    if (!next.delete(laneId)) next.add(laneId);
    setCollapsedLanes(next);
  };
  // Cards and lane headers are memoized: hand them a stable function that calls the latest toggle.
  const latestToggleLane = useRef(toggleLane);
  latestToggleLane.current = toggleLane;
  const toggleEpic = useCallback((epicUid: string) => {
    latestToggleLane.current(epicLaneId(epicUid));
  }, []);
  const foldAllEpics = (fold: boolean): void => {
    const next = new Set(collapsedLanes);
    for (const id of epicLaneIds) {
      if (fold) next.add(id);
      else next.delete(id);
    }
    setCollapsedLanes(next);
  };
  /** Focus waiting for a card or row to be drawn (see `FocusRequest`); one at a time. */
  const [pendingFocus, setPendingFocus] = useState<FocusRequest | null>(null);
  const focusWhenDrawn = (ids: readonly string[], then: () => void): void => {
    const request: FocusRequest = focusRequest(ids, then, () => {
      setPendingFocus((r) => (r === request ? null : r));
    });
    setPendingFocus(request);
  };
  // One that's never drawn gives up, rather than taking focus whenever it finally shows.
  useEffect(() => {
    if (!pendingFocus) return;
    const timer = setTimeout(() => {
      setPendingFocus((r) => (r === pendingFocus ? null : r));
    }, FOCUS_GIVE_UP_MS);
    return (): void => {
      clearTimeout(timer);
    };
  }, [pendingFocus]);
  /**
   * Unfolds the parents hiding `uid` in the current view, if any; true when there were some. The
   * Timeline nests only within a lane, so there only a parent row in its lane hides it.
   */
  const unfoldParentsOf = (uid: string): boolean => {
    const timelineParents = viewMode === "timeline" ? laneParents(graph.nodes, lanesFor(view.groupBy, insights)) : null;
    const parentOf = (u: string): string | undefined => (timelineParents ? timelineParents.get(u) : nodesByUid.get(u)?.parentUid);
    const next = unfoldedToShow(uid, collapsedParents, parentOf);
    if (next) setCollapsedParents(next);
    return next !== null;
  };
  /** In the Graph, an issue inside a folded epic or parent is revealed by unfolding those first. */
  const focusInGraph = (uid: string, moveFocus = true, follow = false): void => {
    // A ghost epic with loaded children is drawn as its summary while folded.
    const isFoldedGhostEpic = foldedEpics.has(uid) && nodesByUid.get(uid)?.ghost && graph.nodes.some((n) => n.epic?.uid === uid);
    if (isFoldedGhostEpic) return void focusGraphNode(summaryUid(uid), moveFocus, follow);
    const epicUid = nodesByUid.get(uid)?.epic?.uid;
    const inEpic = !nodesByUid.get(uid)?.ghost && epicUid && foldedEpics.has(epicUid);
    if (inEpic && epicUid === uid) return void focusGraphNode(summaryUid(epicUid), moveFocus, follow);
    const inParent = unfoldParentsOf(uid);
    if (!inEpic && !inParent) return void focusGraphNode(uid, moveFocus, follow);
    if (inEpic) toggleEpic(epicUid);
    // Once the re-layout draws the issue, in whichever view drew it.
    focusWhenDrawn([uid], () => {
      latestFocusInView.current(uid, moveFocus, follow);
    });
  };
  /** In the timeline, an issue inside a collapsed lane is revealed by expanding that lane first. */
  const focusInTimeline = (uid: string, moveFocus = true, follow = false): void => {
    const node = nodesByUid.get(uid);
    const laneId = node ? lanesFor(view.groupBy, insights)?.(node).id : undefined;
    const inLane = laneId !== undefined && collapsedLanes.has(laneId);
    const inParent = unfoldParentsOf(uid);
    if (!inLane && !inParent) return void focusTimelineRow(uid, moveFocus, follow);
    if (inLane) {
      const next = new Set(collapsedLanes);
      next.delete(laneId);
      setCollapsedLanes(next);
    }
    // The lane's rows slide out of its header for FOLD_MS; scroll once the target has landed,
    // or the smooth scroll would aim at where the row was mid-animation.
    const settleMs = prefersReducedMotion() ? 0 : FOLD_MS;
    setTimeout(() => {
      requestAnimationFrame(() => {
        focusTimelineRow(uid, moveFocus, follow);
      });
    }, settleMs);
  };
  const focusInView = viewMode === "graph" ? focusInGraph : focusInTimeline;
  // Read when a waiting focus is answered, a render or more after it was asked for.
  const latestFocusInView = useRef(focusInView);
  latestFocusInView.current = focusInView;
  // The issue open in the details panel. It closes by itself if the issue leaves the loaded graph.
  const [selectedUid, setSelectedUid] = useState<string | null>(null);
  // Opening an issue moves focus into the panel; following links with the arrow keys doesn't.
  const [detailFocusRequest, setDetailFocusRequest] = useState(0);
  const { remember: rememberDetailOpener, restore: restoreDetailFocus } = useFocusReturn();
  const selectIssue = useCallback(
    (uid: string) => {
      // What opened the panel, not a link followed inside it.
      if (!document.getElementById(ISSUE_DETAIL_ID)?.contains(document.activeElement)) rememberDetailOpener();
      setSelectedUid(uid);
      setDetailFocusRequest((n) => n + 1);
    },
    [rememberDetailOpener],
  );
  // From the insights, which already traverse the graph for it.
  const downstream = baseInsights.downstream;
  // The user's sort, shared by the Graph (within columns) and the Timeline (rows); null keeps each
  // view's own order. The Graph breaks ties by key; the Timeline by start date (tidier arrows).
  const sortContext = useMemo(
    () => ({ openBlockers: insights.openBlockers, downstream, forecast: forecast.timeline }),
    [insights.openBlockers, downstream, forecast.timeline],
  );
  const order = useMemo(() => ticketComparator(sort, sortContext), [sort, sortContext]);
  const rowOrder = useMemo(() => ticketComparator(sort, sortContext, { ties: "leave" }), [sort, sortContext]);

  const selectedNode = selectedUid ? nodesByUid.get(selectedUid) : undefined;
  const selectedEntry = selectedNode && selectedNode.statusCategory !== "done" ? forecast.timeline.get(selectedNode.uid) : undefined;
  // A linked issue on a disabled or removed site can't be fetched; its panel just omits the description.
  const describedSite = selectedNode ? config?.sites.find((s) => s.id === selectedNode.siteId && s.enabled) : undefined;
  const description = useDescription(
    jiraSource,
    describedSite ? (selectedNode ?? null) : null,
    describedSite && config ? descriptionSourceKey(config.backend, describedSite, domino.credentialEpoch) : "",
    domino.background.lastUpdated,
  );
  const detail: IssueDetailData | null = selectedNode
    ? {
        node: selectedNode,
        graph,
        unblocks: downstream.get(selectedNode.uid)?.size ?? 0,
        openBlockers: insights.openBlockers.get(selectedNode.uid) ?? 0,
        critical: insights.critical.nodes.includes(selectedNode.uid),
        aging: insights.aging.get(selectedNode.uid),
        changes: insights.changed.get(selectedNode.uid) ?? [],
        history: history.status === "done" ? history.history.get(selectedNode.uid) : undefined,
        releases: (selectedNode.releases ?? []).map((release) => ({
          release,
          misses: releases.some((s) => s.release.uid === release.uid && s.atRisk.includes(selectedNode.uid)),
        })),
        forecastDone: selectedEntry && lastDayOf(selectedEntry),
        // `visibleSubgraph` drops an issue only for the issue filters or, for one outside the scope,
        // because no shown link kind reaches it: so whichever clearing the issue filters doesn't fix.
        hiddenBy: drawnUids.has(selectedNode.uid) ? undefined : revealableUids.has(selectedNode.uid) ? "issue filters" : "link filters",
      }
    : null;
  /** Closing returns focus to the card or row the panel was showing, so keyboard users aren't lost. */
  const closeDetail = (): void => {
    const uid = selectedUid;
    setSelectedUid(null);
    if (!uid) return;
    // Back to the card or row of the issue it showed; if a filter or fold has hidden that, to what
    // opened the panel, then the view's Tab stop; with everything filtered out, to the canvas
    // message's Clear filters.
    restoreDetailFocus((opener) => [viewItemOf(uid), opener, viewTabStop(), document.querySelector<HTMLElement>(".canvas-message button")]);
  };
  // How many links "Hide implied links" removes from what's drawn (counted even while it's off),
  // on the graph actually drawn: folded epics have their own, combined links.
  const drawnGraph = useMemo(
    () => (viewMode === "graph" ? (collapseAll(graph, insights, foldedEpics, collapsedParents)?.graph ?? graph) : graph),
    [viewMode, foldedEpics, collapsedParents, graph, insights],
  );
  /**
   * The issues actually on screen in this view: as drawn (folded epics included), with a folded
   * epic's summary card standing for its members. For the glance tiles and the "all hidden" message.
   */
  const onScreenUids = useMemo(() => {
    const out = new Set<string>();
    for (const n of visibleSubgraph(drawnGraph, { ...filters, hideImplied: false }).nodes) {
      out.add(n.uid);
      if (n.rollup) for (const m of [n.rollup.epicUid, ...n.rollup.members]) out.add(m);
    }
    return out;
  }, [drawnGraph, filters]);
  const impliedLinkCount = useMemo(() => visibleSubgraph(drawnGraph, { ...filters, hideImplied: true }).implied, [drawnGraph, filters]);
  /**
   * Arrow keys on a card, and ←/→ on a timeline row, follow the drawn blocking links (see `step`);
   * an open details panel follows along. (A row's ↑/↓ move through the timeline in order instead.)
   */
  const trail = useRef<Trail | null>(null);
  /** Where the drawn issues are right now, over the links drawn (read at key press, not render). */
  const layoutNow = (): TraverseLayout => {
    const { nodes, edges } = visibleSubgraph(drawnGraph, filters);
    if (viewMode === "graph") return screenLayout(edges);
    // The Timeline draws a folded parent's sub-issues' arrows from its row: follow them from there too.
    return screenLayout(withFoldedEnds(edges, foldedRows(nodes, lanesFor(view.groupBy, insights), collapsedParents)));
  };
  const traverse = (uid: string, move: Move): boolean => {
    const result = step(uid, move, trail.current, layoutNow());
    if (!result) return false;
    trail.current = result.trail;
    if (selectedUid) setSelectedUid(result.target);
    focusInView(result.target, true, true);
    return true;
  };
  // Cards are memoized: hand them a stable function that calls the latest `traverse`.
  const latestTraverse = useRef(traverse);
  latestTraverse.current = traverse;
  const onTraverse = useCallback((uid: string, move: Move) => latestTraverse.current(uid, move), []);
  /** While a card or row has keyboard focus, the cards its ← and → would reach are marked. */
  const [preview, setPreview] = useState<LinkPreview>(null);
  const previewFrom = (el: Element): LinkPreview => {
    const uid = el.getAttribute("data-uid") ?? el.getAttribute("data-tl-uid");
    if (!uid || !el.matches(":focus-visible")) return null;
    return linkPreview(uid, trail.current, layoutNow());
  };
  const latestPreviewFrom = useRef(previewFrom);
  latestPreviewFrom.current = previewFrom;
  useEffect(() => {
    const onFocusIn = (e: FocusEvent): void => {
      setPreview(e.target instanceof Element ? latestPreviewFrom.current(e.target) : null);
    };
    const onFocusOut = (e: FocusEvent): void => {
      if (e.relatedTarget === null) setPreview(null);
    };
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    return (): void => {
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
    };
  }, []);
  // A new picture (filters, folded epics or parents, view) moves the cards: drop the preview until focus moves.
  useEffect(() => {
    setPreview(null);
  }, [drawnGraph, filters, viewMode, collapsedParents]);
  /**
   * An issue the issue filters keep off screen (filtered itself, or a ghost whose only links go to
   * filtered issues) is revealed by clearing them first, as collapsed lanes are expanded.
   * `moveFocus: false` moves the view without taking keyboard focus (used from the details panel).
   */
  const focusIssue = (uid: string, moveFocus = true): void => {
    const node = nodesByUid.get(uid);
    if (node && !drawnUids.has(uid) && !revealableUids.has(uid)) {
      // Only the hidden link kinds reach it: clearing issue filters wouldn't draw it, so say why.
      setToast({ text: `${node.key} isn't drawn: only links hidden in Display → Links reach it.` });
      return;
    }
    // Clear the issue filters only when that would actually draw it; otherwise leave them alone.
    if (!node || drawnUids.has(uid) || !hasIssueFilters(filters.issues)) {
      focusInView(uid, moveFocus);
      return;
    }
    const kept = filters.issues;
    setFilters({ ...filters, issues: NO_ISSUE_FILTERS });
    setToast({
      text: `Cleared the Display filters to show ${node.key}.`,
      action: {
        label: "Undo",
        run: () => {
          setFilters((f) => ({ ...f, issues: kept }));
        },
      },
    });
    // A folded parent would keep it from ever being drawn: unfold it now, with the filters.
    unfoldParentsOf(uid);
    // Layout runs off the main thread: once the issue (or the epic card it's folded into) is
    // drawn, focus it; the focus helpers handle folded epics and collapsed lanes.
    const epicUid = node.epic?.uid;
    focusWhenDrawn(epicUid ? [uid, summaryUid(epicUid)] : [uid], () => {
      latestFocusInView.current(uid, moveFocus);
    });
  };
  useViewHotkeys(setViewMode);

  const errors = load.status === "done" ? load.result.errors : [];
  const full = graph.nodes.filter((n) => !n.ghost).length;

  return (
    <div className="app">
      <LiveRegions />
      <header className="topbar">
        <h1 className="brand">
          <BrandMark /> Domino
        </h1>
        {config && (
          <>
            <SavedViewsMenu
              views={savedViews}
              onApply={applyView}
              onSave={(name) => {
                setSavedViews(upsertView(savedViews, currentView(name)));
              }}
              onDelete={(name) => {
                setSavedViews(savedViews.filter((v) => v.name !== name));
              }}
              onImport={(imported) => {
                const report = mergeViews(savedViews, imported);
                setSavedViews(report.views);
                return report;
              }}
            />
            <SiteSelector sites={config.sites} selected={domino.selected} onChange={domino.setSelected} />
            {/* Remount when a saved view swaps the scope, so the inputs show it. */}
            <ScopeInputs
              key={JSON.stringify(domino.scope)}
              sites={domino.selectedSites}
              scope={domino.scope}
              onApply={domino.applyScope}
              countQuery={countQuery}
              maxTickets={limitsOf(domino.config ?? {}).maxTickets}
            />
          </>
        )}
        <QuickFind nodes={stale ? NO_NODES : graph.nodes} showSite={domino.loadedSiteCount > 1} onPick={focusIssue} />
        <ViewToggle value={viewMode} onChange={setViewMode} />

        <RefreshButton
          refreshing={domino.background.refreshing || load.status === "loading"}
          lastUpdated={domino.background.lastUpdated}
          // With data on screen, refresh in place; otherwise (nothing loaded, or a failed load) load again.
          onRefresh={() => {
            if (load.status === "done") void domino.refresh();
            else if (load.status !== "loading") domino.reload();
          }}
        />
        <button
          type="button"
          className="icon-btn"
          onClick={() => {
            setSettingsOpen(true);
          }}
          aria-label="Settings"
          title="Settings"
        >
          <Icon name="settings" />
        </button>
      </header>

      <BannerArea>
        {domino.configError && (
          <Banner id={`config-error:${domino.configError}`} severity="error" className="banner error">
            Could not load configuration: {domino.configError}
          </Banner>
        )}
        {domino.configFile && (
          <ConfigProblemBanner
            status={domino.configFile}
            onReload={domino.reloadConfigFile}
            onStartFresh={async () => {
              const setAside = await domino.startFreshConfig();
              if (setAside) setToast({ text: `Started fresh. Your old settings file is kept at ${setAside}.` });
              // The banner is gone: on to adding a site.
              requestAnimationFrame(() => focusFirst(".canvas-message button", 'button[aria-label="Settings"]'));
            }}
            onReveal={() => domino.store.revealFile()}
            onOpenSettings={() => {
              setSettingsOpen(true);
            }}
          />
        )}
        <UpdateBanner updates={updates} />
        {config && (
          <ErrorBanner
            errors={errors}
            // Only sites still selected: a deselected one's failure isn't news.
            lagging={domino.background.lagging.filter((l) => domino.selected.includes(l.siteId))}
            sites={config.sites}
            attempted={domino.selectedSites.length}
            onRetry={domino.reload}
            onOpenSettings={() => {
              setSettingsOpen(true);
            }}
          />
        )}
        {config && (
          <EmptySearchBanner
            // Only for what's on screen: the scope asked for, loaded. Null while loading keeps a dismissal.
            searches={
              load.status === "done" && loadView.mode === "current"
                ? emptyScopedSearches(domino.scope, config.sites, load.result, domino.background.lagging)
                : null
            }
            sites={config.sites}
            onOpenSettings={() => {
              setSettingsOpen(true);
            }}
          />
        )}
      </BannerArea>

      <main className="workspace">
        <aside className="sidebar" aria-label="Insights, filters and warnings">
          <div className={stale ? "sidebar-data stale" : "sidebar-data"} ref={inertWhileStale} aria-hidden={stale || undefined}>
            <SidebarSection id="glance" title="At a glance">
              <Glance
                scope={glanceScope}
                loaded={loaded}
                onScope={(scope) => {
                  setGlanceScope(scope);
                  // An active tile highlight follows the switch (Blocked stays Blocked, for the new scope),
                  // so there's always a pressed tile that clears it. "Changed" belongs to its own panel.
                  if (view.highlight !== "none" && view.highlight !== "changed") setView({ ...view, highlightScope: scope });
                }}
                everyoneSummary={
                  stale ? (
                    `Loading ${scopeLabel(domino.scope, domino.selectedSites)}…`
                  ) : loaded ? (
                    <>
                      {full} tickets · {graph.nodes.length - full} outside scope ·{" "}
                      <Freshness background={domino.background} sites={config?.sites ?? []} updating={loadView.busy} shownAt={shownAt} />
                    </>
                  ) : loadView.busy ? (
                    "Loading tickets…"
                  ) : (
                    ""
                  )
                }
                insights={insights}
                nodes={nodesByUid}
                myself={myself}
                sites={config?.sites ?? []}
                highlightFor={highlightFor}
                drawn={hasIssueFilters(filters.issues) ? onScreenUids : undefined}
                onHighlight={(scope, h) => {
                  setHighlight(scope)(h);
                }}
              />
            </SidebarSection>
            {(loaded || graph.cycles.length > 0) && (
              <SidebarSection id="warnings" title="Warnings" badge={graph.cycles.length} tone="warn" empty={graph.cycles.length === 0}>
                <WarningsPanel graph={graph} onFocusNode={focusIssue} />
              </SidebarSection>
            )}
            {changes && (
              <SidebarSection
                id="changes"
                title="Since you last looked"
                badge={changes.byIssue.size}
                empty={loaded && !hasChanges(changes)}
              >
                <ChangesPanel
                  changes={changes}
                  nodes={nodesByUid}
                  highlight={highlightFor("all")}
                  onHighlight={setHighlight("all")}
                  onPick={focusIssue}
                  onMarkSeen={() => {
                    markSeen();
                    if (view.highlight === "changed") setView({ ...view, highlight: "none" });
                  }}
                />
              </SidebarSection>
            )}
            <SidebarSection
              id="finish-first"
              title="Finish first"
              badge={insights.unblockers.length || undefined}
              empty={loaded && insights.unblockers.length === 0}
            >
              <FinishFirst insights={insights} nodes={nodesByUid} onPick={focusIssue} />
            </SidebarSection>
            {releases.length > 0 && (
              <SidebarSection
                id="releases"
                title="Releases"
                badge={atRiskCount || undefined}
                badgeLabel="tickets forecast to miss their release"
                tone={atRiskCount ? "warn" : undefined}
                empty={releases.every((s) => s.release.released)}
              >
                <ReleasesPanel
                  releases={releases}
                  nodes={nodesByUid}
                  today={forecast.today}
                  showSite={domino.loadedSiteCount > 1}
                  onPick={focusIssue}
                />
              </SidebarSection>
            )}
          </div>
          <SidebarSection id="display" title="Display" badge={hiddenIssueCount || undefined} badgeLabel="tickets hidden by filters">
            <FilterPanel
              filters={filters}
              onFilters={setFilters}
              view={view}
              onView={setView}
              epicFolds={
                view.groupBy === "epic" && epicLaneIds.size > 0
                  ? {
                      total: epicLaneIds.size,
                      folded: [...epicLaneIds].filter((id) => collapsedLanes.has(id)).length,
                      onFoldAll: foldAllEpics,
                    }
                  : undefined
              }
              issues={overviewIssues ?? loadedIssues}
              loadedWithFilters={loadedNarrowed ? { onLoadAll: loadUnnarrowed } : undefined}
              serverValues={serverValues}
              valueCounter={serverValues && valueCounter}
              impliedLinks={impliedLinkCount}
            />
          </SidebarSection>
          <SidebarSection id="legend" title="Legend" defaultOpen={false}>
            {viewMode === "timeline" ? <TimelineLegend types={issueTypes} /> : <Legend types={issueTypes} />}
          </SidebarSection>
        </aside>
        <section
          className={detail && !stale ? "canvas has-detail" : "canvas"}
          aria-label={viewMode === "graph" ? "Dependency graph" : "Timeline"}
          aria-busy={loadView.busy}
          // Esc from a card or row: close the details, or else clear the highlight. (The details
          // panel handles its own Esc.)
          onKeyDown={(e) => {
            if (e.key !== "Escape" || e.defaultPrevented) return;
            // Not from a field, menu or dialog: Esc there is that control's own business.
            if (e.target instanceof Element && e.target.closest("input, select, textarea, details, [role=menu], [role=listbox], dialog"))
              return;
            if (selectedUid) closeDetail();
            else if (shownView.highlight !== "none") setView({ ...view, highlight: "none", highlightScope: "all" });
            else return;
            e.preventDefault();
          }}
        >
          <div className={stale ? "canvas-body stale" : "canvas-body"} ref={inertWhileStale} aria-hidden={stale || undefined}>
            <FocusRequestContext.Provider value={pendingFocus}>
              {viewMode === "graph" ? (
                <Canvas
                  graph={graph}
                  insights={insights}
                  filters={filters}
                  view={shownView}
                  showSiteBadges={domino.loadedSiteCount > 1}
                  foldedEpics={foldedEpics}
                  onToggleEpic={toggleEpic}
                  foldedParents={collapsedParents}
                  onFoldedParents={setCollapsedParents}
                  selectedUid={selectedUid}
                  onSelect={selectIssue}
                  onTraverse={onTraverse}
                  linkPreview={preview}
                  scopeKey={shownScopeKey}
                  stale={stale}
                  order={order}
                  onClearSort={clearSort}
                />
              ) : (
                <Suspense fallback={<div className="canvas-message">Loading timeline…</div>}>
                  <Timeline
                    graph={graph}
                    insights={insights}
                    filters={filters}
                    view={shownView}
                    history={history}
                    settings={estimates}
                    onSettings={setEstimates}
                    onOpen={openExternal}
                    collapsedLanes={collapsedLanes}
                    onCollapsedLanes={setCollapsedLanes}
                    collapsedParents={collapsedParents}
                    onCollapsedParents={setCollapsedParents}
                    selectedUid={selectedUid}
                    onSelect={selectIssue}
                    onTraverse={onTraverse}
                    linkPreview={preview}
                    stale={stale}
                    order={rowOrder}
                    onClearSort={clearSort}
                    scopeKey={shownScopeKey}
                  />
                </Suspense>
              )}
            </FocusRequestContext.Provider>
          </div>
          <LoadPill
            view={loadView}
            sites={domino.selectedSites}
            scopeLabel={scopeLabel(domino.scope, domino.selectedSites)}
            failureText={
              loadView.failure === null
                ? null
                : loadView.mode === "other"
                  ? otherScopeFailureText(scopeLabel(domino.scope, domino.selectedSites), loadView.failure)
                  : failureText(loadView.failure, shownAt, Date.now())
            }
            onRetry={domino.reload}
          />
          <CanvasMessage
            domino={domino}
            view={loadView}
            onOpenSettings={() => {
              setSettingsOpen(true);
            }}
            narrowing={narrowing}
            onLoadNarrowed={loadNarrowed}
            narrowingBusy={lookingUpHidden}
            hiddenByFilters={loadedIssues.length > 0 && !loadedIssues.some((n) => onScreenUids.has(n.uid)) ? loadedIssues.length : 0}
            onClearFilters={() => {
              setFilters({ ...filters, issues: NO_ISSUE_FILTERS });
              // The message (and this button) goes away: keep focus in reach, on the first filter
              // (or the Display section's toggle while it's folded away).
              focusFirst('[aria-label="Statuses to show"] button', '[data-section="display"] .sb-toggle');
            }}
          />
          <Toast toast={toast} onDismiss={dismissToast} />
          {detail && !stale && (
            <IssueDetail
              data={detail}
              onSelect={(uid) => {
                selectIssue(uid);
                focusIssue(uid, false); // keep keyboard focus in the panel
              }}
              onOpen={openExternal}
              onClose={closeDetail}
              focusRequest={detailFocusRequest}
              onShowHidden={() => {
                // The Show button goes away with the filters: keep focus in the panel, on its title.
                document.getElementById("issue-detail-title")?.focus();
                focusIssue(detail.node.uid, false);
              }}
              description={description.state}
              onRetryDescription={description.retry}
            />
          )}
        </section>
      </main>

      {settingsEverOpened && (
        <Suspense fallback={null}>
          <SettingsDialog
            domino={domino}
            open={settingsOpen}
            onClose={() => {
              setSettingsOpen(false);
            }}
            refreshMinutes={refreshMinutes}
            onRefreshMinutes={setRefreshMinutes}
            notifyUnblocked={notifyUnblocked}
            onNotifyUnblocked={setNotifyUnblocked}
            updates={updates}
            autoUpdateCheck={autoUpdateCheck}
            onAutoUpdateCheck={setAutoUpdateCheck}
          />
        </Suspense>
      )}
    </div>
  );
}

/**
 * A button that loads with the Display filters: while the hidden assignees are looked up first, it
 * stays in place (and focusable) but does nothing, and says so once that's `slow`. The canvas times
 * that, so its message re-renders, and is announced, with the new label.
 */
function NarrowButton({
  className,
  busy,
  slow,
  onClick,
  children,
}: {
  className: string;
  busy: boolean;
  slow: boolean;
  onClick: () => void;
  children: React.ReactNode;
}): ReactElement {
  return (
    <button
      type="button"
      className={className}
      aria-disabled={busy || undefined}
      aria-busy={busy || undefined}
      onClick={busy ? undefined : onClick}
    >
      {slow ? "Looking up hidden assignees…" : children}
    </button>
  );
}

function CanvasMessage({
  domino,
  view,
  onOpenSettings,
  hiddenByFilters,
  onClearFilters,
  narrowing,
  onLoadNarrowed,
  narrowingBusy,
}: {
  domino: ReturnType<typeof useDomino>;
  view: LoadView;
  onOpenSettings: () => void;
  /** How many loaded issues there are when the Display filters hide every one of them (else 0). */
  hiddenByFilters: number;
  onClearFilters: () => void;
  /** Over the cap: what the Display filters would leave of the query, and loading just that. */
  narrowing: Narrowing;
  onLoadNarrowed: () => void;
  /** Looking up the hidden assignees before loading with the filters. */
  narrowingBusy: boolean;
}): ReactElement | null {
  const { load, selectedSites, graph } = domino;
  const said = useAnnounced<HTMLDivElement>();
  const narrowingSlow = useDelayed(narrowingBusy, 200);
  let msg: React.ReactNode = null;
  if (selectedSites.length === 0 && domino.config) {
    const why = noSitesShown(domino.config.sites);
    msg =
      why === "none selected" ? (
        "Select at least one site in Sites, top left."
      ) : (
        <>
          {why === "none" ? "No Jira sites yet." : "All your sites are turned off."}{" "}
          <button type="button" className="link-btn" onClick={onOpenSettings}>
            {why === "none" ? "Add one in Settings" : "Turn one on in Settings"}
          </button>
        </>
      );
  } else if (view.mode === "empty" && view.busy) msg = <LoadingMessage sites={selectedSites} progress={view.progress} />;
  // With tickets still on screen, the pill reports the failure instead.
  else if (load.status === "failed" && !view.shown) {
    msg = (
      <>
        Loading failed: {load.message}{" "}
        <button type="button" className="link-btn" onClick={domino.reload}>
          Retry
        </button>
      </>
    );
  } else if (load.status === "done" && load.result.kind === "overCap") {
    const limits = limitsOf(domino.config ?? {});
    const raise = (
      <button type="button" className="link-btn" onClick={onOpenSettings}>
        raise the limit in Settings
      </button>
    );
    msg = (
      <>
        <strong>{overCapHeadline(load.result)}</strong> Domino shows at most {limits.maxTickets.toLocaleString()}.{" "}
        {narrowing.kind === "fits" ? (
          <>
            With the Display filters, {narrowing.count.toLocaleString()} match.{" "}
            <NarrowButton className="primary" busy={narrowingBusy} slow={narrowingSlow} onClick={onLoadNarrowed}>
              Load these {narrowing.count.toLocaleString()}
            </NarrowButton>
          </>
        ) : narrowing.kind === "over" ? (
          <>
            With the Display filters, {narrowing.count.toLocaleString()} still match: hide more to load them, or {raise}.
          </>
        ) : narrowing.kind === "links" ? (
          <>
            Hide more with the Display filters and{" "}
            <NarrowButton className="link-btn" busy={narrowingBusy} slow={narrowingSlow} onClick={onLoadNarrowed}>
              load again
            </NarrowButton>
            , or {raise}.
          </>
        ) : narrowing.kind === "incomplete" ? (
          <>
            A site&apos;s search stopped short of all its matching tickets, so Domino can&apos;t count what the Display filters leave.{" "}
            <NarrowButton className="link-btn" busy={narrowingBusy} slow={narrowingSlow} onClick={onLoadNarrowed}>
              Search again with the filters
            </NarrowButton>
            , narrow the query, or {raise}.
          </>
        ) : load.result.overview ? (
          <>Hide some with the Display filters to load the rest, narrow the query, or {raise}.</>
        ) : (
          <>Narrow the scope with a tighter JQL, an epic, or a smaller depth, or {raise}.</>
        )}
      </>
    );
  } else if (load.status === "done" && load.result.kind === "ok" && graph.nodes.length === 0 && load.result.errors.length === 0)
    msg = "No tickets match this scope.";
  // Not over another scope's faded tickets; a refresh of this scope keeps them usable, so it says.
  else if (hiddenByFilters > 0 && !view.stale) {
    msg = (
      <>
        {hiddenByFilters === 1 ? "The one ticket is" : `All ${hiddenByFilters} tickets are`} hidden by the Display filters.{" "}
        <button type="button" className="link-btn" onClick={onClearFilters}>
          Clear filters
        </button>
      </>
    );
  }
  if (!msg) return null;
  return (
    <div className="canvas-message">
      <div ref={said}>{msg}</div>
    </div>
  );
}

function Legend({ types }: { types: readonly string[] }): ReactElement {
  return (
    <>
      <ul className="legend-list">
        <li>
          <span className="swatch status-todo" aria-hidden="true" /> To Do
        </li>
        <li>
          <span className="swatch status-inprogress" aria-hidden="true" /> In Progress
        </li>
        <li>
          <span className="swatch status-done" aria-hidden="true" /> Done
        </li>
        <li>
          <span className="legend legend-cycle" aria-hidden="true" /> Blocking cycle
        </li>
        <li>
          <span className="legend legend-critical" aria-hidden="true" /> Critical path
        </li>
        <li>
          <span className="swatch ghost-swatch" aria-hidden="true" /> Outside scope
        </li>
      </ul>
      <TypeKey types={types} />
      <p className="hint">Hover or focus a card to trace its blockers. Enter or click shows its details; ⌘/Ctrl+click opens it in Jira.</p>
      <p className="hint">
        <kbd>←</kbd> <kbd>→</kbd> follow blocking links · <kbd>↑</kbd> <kbd>↓</kbd> move to the card above or below
      </p>
      <p className="hint">
        <kbd>/</kbd> find · <kbd>g</kbd> graph · <kbd>t</kbd> timeline
      </p>
    </>
  );
}
