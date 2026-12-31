// The only data shapes UI components consume.

export type StatusCategory = "todo" | "inprogress" | "done" | "unknown";

/** Visual/semantic family of a link. "duplicates" covers both duplicates and clones. */
export type LinkKind = "blocks" | "relates" | "duplicates";

export type GraphNode = {
  uid: string; // `${siteId}:${key}`
  siteId: string; // configured site id, or the host for unconfigured Jira sites
  siteLabel: string;
  siteColor?: string;
  /** Set on tickets from GitHub sites (issues and pull requests); absent for Jira. */
  siteKind?: "github";
  /** GitHub only: the ticket had more timeline events than one page, so some of its links may be missing. */
  linksIncomplete?: true;
  key: string;
  summary: string;
  issueType: string;
  statusName: string;
  statusCategory: StatusCategory;
  /** Absent when the issue has none. */
  priority?: Priority;
  assigneeName?: string;
  assigneeAvatarUrl?: string;
  /** Jira account ids, for matching "assigned to me" / "reported by me" against `GET /myself`. */
  assigneeAccountId?: string;
  /** Further assignees' account ids (GitHub tickets can have several); `assigneeName` shows only the first. */
  otherAssigneeAccountIds?: readonly string[];
  reporterAccountId?: string;
  reporterName?: string;
  storyPoints?: number;
  url: string;
  ghost: boolean;
  /**
   * The issue's direct parent (a GitHub sub-issue's parent issue, a Jira child's epic or story), loaded
   * or not. Unknown for ghosts; the legacy Epic Link isn't a parent (it's only `epic`).
   */
  parentUid?: string;
  /** The epic this issue rolls up to (an epic points at itself). Unknown for ghosts. */
  epic?: EpicRef;
  /** Jira's numeric issue id, needed to match changelog entries. Unknown for ghosts. */
  jiraId?: string;
  /**
   * Set on collapsed-epic summary nodes, and on parents folded over their sub-issues: what the
   * folded issues look like together.
   */
  rollup?: EpicRollup;
  /** Calendar days ("YYYY-MM-DD") from Jira fields. */
  dates?: { resolved?: string; due?: string; created?: string };
  /** The releases (Jira fix versions) the issue is planned for; archived versions are left out. */
  releases?: readonly Release[];
};

/** A Jira release (project version). Versions belong to one site, so `uid` is site-qualified. */
export type Release = Readonly<{
  uid: string;
  siteId: string;
  name: string;
  /** Release date ("YYYY-MM-DD"), if one is set. */
  date?: string;
  released: boolean;
}>;

/**
 * A Jira priority as the site defines it. `rank` is its place in the site's own order (0 = most
 * severe); unknown when the site's priority list couldn't be loaded.
 */
export type Priority = Readonly<{ name: string; iconUrl?: string; rank?: number }>;

export type EpicRef = { uid: string; key: string; summary?: string; url: string };

export type EpicRollup = {
  /** The epic, or the folded parent. */
  epicUid: string;
  /** Set when a parent is folded over its sub-issues (its own card), not an epic into a summary. */
  parent?: true;
  /** In-scope member issues (not the epic or parent itself). */
  members: readonly string[];
  /** The loaded issues it counts (`done`, `blocked`, `aging`): its members, an epic summary's own members in place of it. */
  memberNodes: readonly GraphNode[];
  done: number;
  blocked: number;
  aging: number;
};

export type GraphEdge = {
  id: string;
  source: string; // uid of the blocker / outward side
  target: string; // uid of the blocked / inward side
  kind: LinkKind;
  linkType: string; // outward verb, e.g. "blocks", "clones"
  linkId: string;
  crossSite: boolean;
  /** Set on edges that combine several links between collapsed epics. */
  aggregate?: { links: number; open: number };
};

export type Cycle = string[]; // uids, in cycle order

export type Graph = {
  nodes: GraphNode[];
  edges: GraphEdge[];
  cycles: Cycle[];
  /** Blocks edges whose endpoints lie in the same cycle; drawn red. */
  cycleEdgeIds: ReadonlySet<string>;
  /** Back edges removed so the blocks graph is acyclic (layout + critical path only). */
  brokenEdgeIds: ReadonlySet<string>;
};

export const uidOf = (siteId: string, key: string): string => `${siteId}:${key}`;
