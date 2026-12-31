// GitHub GraphQL shapes, as the queries in src-tauri/src/github/queries/ return them. Only src/data
// may import these: toRaw.ts maps them onto the Jira-shaped model everything else reads. Fields are
// optional because the JSON arrives unvalidated (the Rust side passes it through).

export type GhRepository = {
  nameWithOwner?: string;
  /** On full pull requests only. */
  defaultBranchRef?: { name?: string } | null;
};

export type GhUser = { login?: string; name?: string | null; avatarUrl?: string };

/** An issue or pull request as embedded in another one's links (the LinkedIssue / LinkedPull fragments). */
export type GhLinked = {
  __typename?: "Issue" | "PullRequest";
  number?: number;
  title?: string;
  /** Issues only (pull requests send `pullState`). */
  state?: "OPEN" | "CLOSED";
  /** Pull requests only: their `state`, aliased because GraphQL can't give IssueState and PullRequestState one name. */
  pullState?: "OPEN" | "CLOSED" | "MERGED";
  /** Issues only: why it was closed. */
  stateReason?: "COMPLETED" | "NOT_PLANNED" | "DUPLICATE" | "REOPENED" | null;
  /**
   * Issues only: the native status (GitHub's planning status), null when it has none and missing on a
   * server without them. The category's `key` is `backlog`, `planned`, `started`, `completed`,
   * `not_planned` or `duplicate`, and GitHub may add more; `state` says whether it's open or closed.
   */
  status?: GhIssueStatus | null;
  /** Pull requests only. */
  isDraft?: boolean;
  merged?: boolean;
  repository?: GhRepository;
};

export type GhIssueStatus = { name?: string; category?: { key?: string; state?: "OPEN" | "CLOSED" } };

export type GhConnection<T> = { nodes?: (T | null)[]; pageInfo?: { hasNextPage?: boolean } };

export type GhTimelineItem =
  | { __typename: "CrossReferencedEvent"; willCloseTarget?: boolean; source?: GhLinked | null }
  | { __typename: "ConnectedEvent" | "DisconnectedEvent"; subject?: GhLinked | null };

/**
 * One of an issue's organization-level issue fields (the IssueFieldValues fragment): a single-select's
 * chosen option (`name`) with the field's options, or a number's or a date's `value`. Other kinds of
 * field arrive with only their `__typename`.
 */
export type GhIssueFieldValue = {
  __typename?: string;
  name?: string;
  value?: number | string;
  field?: { name?: string; options?: ({ name?: string; priority?: number | null } | null)[] } | null;
};

export type GhMilestone = { id?: string; title?: string; dueOn?: string | null; state?: "OPEN" | "CLOSED" };

/** A full issue or pull request (the IssueTicket / PullTicket fragments). */
export type GhNode = GhLinked & {
  /** GraphQL node id. */
  id?: string;
  url?: string;
  createdAt?: string;
  closedAt?: string | null;
  /** The raw Markdown (where link URLs survive) and the rendered plain text (for display). */
  body?: string;
  bodyText?: string;
  author?: GhUser | null;
  assignees?: GhConnection<GhUser>;
  milestone?: GhMilestone | null;
  /** Issues only. */
  issueType?: { name?: string } | null;
  /** Issues only; missing on a server without issue fields. */
  issueFieldValues?: GhConnection<GhIssueFieldValue>;
  /** `parent.parent` is set only to say whether the parent is itself a sub-issue. */
  parent?: (GhLinked & { parent?: { id?: string } | null }) | null;
  subIssuesSummary?: { total?: number };
  blockedBy?: GhConnection<GhLinked>;
  blocking?: GhConnection<GhLinked>;
  /** Pull requests only: the issues merging it will close. */
  closingIssuesReferences?: GhConnection<GhLinked>;
  /**
   * Pull requests only: GitHub's verdict under the base branch's review rules (null when no rule
   * requires reviews), and each reviewer's latest approval or change request, for when it's null.
   */
  reviewDecision?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  latestOpinionatedReviews?: GhConnection<{ state?: string }>;
  /** Pull requests only: the branch it merges into, and the open pull requests whose head is that branch. */
  baseRefName?: string;
  baseRef?: { associatedPullRequests?: GhConnection<GhLinked> } | null;
  timelineItems?: GhConnection<GhTimelineItem>;
  /** Not GitHub's: on `issues` answers, the key it was asked for (a renamed or moved ticket answers under another). */
  requestedKey?: string;
};

export type GhViewer = { login?: string; name?: string | null; avatarUrl?: string };
