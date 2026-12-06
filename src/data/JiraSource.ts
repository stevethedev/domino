import type {
  RawIssue,
  RawIssueChangeLog,
  RawLinkType,
  RawPriority,
  RawProjectIssueType,
  RawRemoteLink,
  RawStatusDef,
  RawUser,
} from "./jiraTypes";

/** The most users one `findUsers` gives (as the Rust core's USER_SEARCH_MAX). */
export const USER_SEARCH_MAX = 100;

/**
 * A search's tickets, with how many it matched in all where the site says (GitHub does; Jira's
 * search doesn't): more than `issues` when the site stopped short (GitHub returns at most 1,000).
 */
export type SearchResult = Readonly<{ issues: RawIssue[]; total?: number }>;

/** Raw, Jira-shaped data access for one site at a time (GitHub sites included: see github/GitHubSource.ts). */
export interface JiraSource {
  /** Pages through results; stops after `maxResults` so over-cap scopes fail fast. On GitHub sites, a GitHub search. */
  fetchByJql(siteId: string, jql: string, maxResults?: number): Promise<SearchResult>;
  /** About how many tickets `fetchByJql` would find, without fetching them. On GitHub sites, a GitHub search. */
  countByJql(siteId: string, jql: string): Promise<number>;
  /** These tickets, where the site's `filter` allows them; the others are left out. */
  fetchByKeys(siteId: string, keys: readonly string[], filter?: string): Promise<RawIssue[]>;
  /** The epic itself plus its children (`parent = KEY`, ANDed with `filter` when given). */
  fetchEpic(siteId: string, key: string, filter?: string): Promise<{ epic: RawIssue; children: RawIssue[] }>;
  fetchIssue(siteId: string, key: string): Promise<RawIssue>;
  /** The issue's description (Atlassian Document Format, unvalidated), or null when it has none. */
  fetchDescription(siteId: string, key: string): Promise<unknown>;
  fetchRemoteLinks(siteId: string, key: string): Promise<RawRemoteLink[]>;
  fetchLinkTypes(siteId: string): Promise<RawLinkType[]>;
  /** Every priority, in the site's configured order (most severe first). */
  fetchPriorities(siteId: string): Promise<RawPriority[]>;
  /** Status changes for these issues (Jira ids), all pages merged. */
  fetchStatusHistory(siteId: string, issueIds: readonly string[]): Promise<RawIssueChangeLog[]>;
  fetchStatuses(siteId: string): Promise<RawStatusDef[]>;
  /** A project's issue types, each with the statuses it can be in. On GitHub sites, the project is ignored. */
  fetchProjectStatuses(siteId: string, project: string): Promise<RawProjectIssueType[]>;
  /**
   * Users whose name or email matches `query` (`GET /user/search`), at most USER_SEARCH_MAX: as
   * many, and there may be more. On GitHub sites, none.
   */
  findUsers(siteId: string, query: string): Promise<RawUser[]>;
  /** Up to USER_SEARCH_MAX users who can be assigned the project's tickets (`GET /user/assignable/search`). On GitHub sites, none. */
  fetchAssignableUsers(siteId: string, project: string): Promise<RawUser[]>;
  /** The signed-in user on this site (`GET /myself`). */
  fetchMyself(siteId: string): Promise<RawUser>;
}
