import { siteKindOf, type SiteConfig } from "../config/types";
import { NO_PRIORITY, UNASSIGNED, type IssueFilters } from "../graph/visible";
import type { GraphNode, StatusCategory } from "../graph/types";

/** Display name -> the Jira account ids seen under it, on one site. */
export type AssigneeAccounts = Readonly<Record<string, readonly string[]>>;

/*
 * The issue filters as search clauses, so a site's search leaves out what they hide instead of
 * Domino fetching it to drop. Each clause may only leave out tickets the filters hide (never one
 * they show): `passesIssueFilters` still decides what loads, so a filter that can't be written
 * exactly is left out, and only costs fetching more than needed.
 */

/** Jira's status category ids, which (unlike the names) are the same on every site and in every language. */
const CATEGORY_ID: Partial<Record<StatusCategory, number>> = { todo: 2, inprogress: 4, done: 3 };

const jqlString = (s: string): string => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const notIn = (field: string, values: readonly string[]): string => `${field} not in (${values.map(jqlString).join(", ")})`;

/** A Jira site's names for something, spelled as it spells them. */
type Names = Pick<ReadonlySet<string>, "has"> & Iterable<string>;
/** The status and priority names a Jira site has. */
export type JiraNames = Readonly<{ statuses: Names; priorities: Names }>;

/**
 * The hidden names JQL can leave out: those the site spells the same way, and only when the filters
 * hide every spelling the site has of them, as JQL drops them all (hiding "In Review" mustn't drop
 * this site's "In review" too).
 */
const writable = (hidden: readonly string[], site: Names): string[] =>
  hidden.filter((h) => site.has(h) && [...site].every((n) => n.toLowerCase() !== h.toLowerCase() || hidden.includes(n)));

/**
 * JQL leaving out what the filters hide, or "" for none. JQL matches names in any case and the
 * filters exactly, so a status or priority is named only if `site` spells it the same way (another
 * site's "In review" would drop this one's "In Review"); types are left out, as there's no list of a
 * site's own to check them against. `not in (…)` also drops tickets with no value, so a priority
 * clause is only written when the filters hide those too, and an assignee clause keeps unassigned
 * tickets with `OR assignee is EMPTY` unless they're hidden. The filters name assignees and JQL wants
 * account ids: `accounts` gives the ids known for each name, and a hidden name without any is left
 * to Domino.
 */
export function narrowJql(f: IssueFilters, site: JiraNames, accounts: AssigneeAccounts = {}): string {
  const clauses: string[] = [];
  const categories = f.hiddenCategories.flatMap((c) => CATEGORY_ID[c] ?? []);
  if (categories.length) clauses.push(`statusCategory not in (${categories.join(", ")})`);
  const statuses = writable(f.hiddenStatuses, site.statuses);
  if (statuses.length) clauses.push(notIn("status", statuses));
  const priorities = writable(f.hiddenPriorities, site.priorities).filter((p) => p !== NO_PRIORITY);
  if (priorities.length && f.hiddenPriorities.includes(NO_PRIORITY)) clauses.push(notIn("priority", priorities));
  const assignee = assigneeClause(f, accounts);
  if (assignee) clauses.push(assignee);
  return clauses.join(" AND ");
}

function assigneeClause(f: IssueFilters, accounts: AssigneeAccounts): string {
  const ids = [
    ...new Set(f.hiddenAssignees.flatMap((name) => (name === UNASSIGNED || !Object.hasOwn(accounts, name) ? [] : (accounts[name] ?? [])))),
  ];
  const unassignedHidden = f.hiddenAssignees.includes(UNASSIGNED);
  if (ids.length === 0) return unassignedHidden ? "assignee is not EMPTY" : "";
  const named = notIn("assignee", ids);
  return unassignedHidden ? named : `(${named} OR assignee is EMPTY)`;
}

/**
 * The Jira account ids behind each hidden assignee name, per site, from tickets Domino has seen
 * (and `known`, from an earlier narrowing, kept for names these tickets no longer show). GitHub
 * sites are left out: a GitHub ticket can have several assignees, and the filters look only at the
 * first, so `-assignee:` would leave out tickets they show.
 */
export function assigneeAccountsOf(
  nodes: readonly GraphNode[],
  hiddenAssignees: readonly string[],
  sites: readonly SiteConfig[],
  known: Readonly<Record<string, AssigneeAccounts>> = {},
): Record<string, AssigneeAccounts> {
  const jira = new Set(sites.filter((s) => siteKindOf(s) === "jira").map((s) => s.id));
  const out = new Map<string, Map<string, Set<string>>>();
  const add = (siteId: string, name: string, id: string): void => {
    const bySite = out.get(siteId) ?? new Map<string, Set<string>>();
    out.set(siteId, bySite.set(name, (bySite.get(name) ?? new Set()).add(id)));
  };
  // The name each account goes by on the tickets now: a known id they show under another name was
  // renamed, and leaving it out would leave out tickets the filters show.
  const nameNow = new Map(
    nodes.flatMap((n) => (n.assigneeAccountId && n.assigneeName ? [[`${n.siteId}\0${n.assigneeAccountId}`, n.assigneeName]] : [])),
  );
  for (const [siteId, names] of Object.entries(known))
    for (const [name, ids] of Object.entries(names))
      if (jira.has(siteId) && hiddenAssignees.includes(name))
        for (const id of ids) if ((nameNow.get(`${siteId}\0${id}`) ?? name) === name) add(siteId, name, id);
  for (const n of nodes) {
    if (n.ghost || !jira.has(n.siteId) || !n.assigneeName || !n.assigneeAccountId || !hiddenAssignees.includes(n.assigneeName)) continue;
    add(n.siteId, n.assigneeName, n.assigneeAccountId);
  }
  return Object.fromEntries(
    [...out].map(([siteId, names]) => [siteId, Object.fromEntries([...names].map(([name, ids]) => [name, [...ids].sort()]))]),
  );
}

/**
 * A GitHub search leaving out what the filters hide, or "" for none: closed tickets when Done is hidden,
 * pull requests by type, and merged pull requests. Hiding Issue isn't `is:pr`, as an issue with a type
 * of its own (Bug, say) still shows. The rest of GitHub's statuses come from reviews, which search
 * can't tell apart exactly, and assignees are named, not logins.
 */
export function narrowGitHub(f: IssueFilters): string {
  const terms: string[] = [];
  if (f.hiddenCategories.includes("done")) terms.push("is:open");
  if (f.hiddenTypes.includes("Pull request")) terms.push("is:issue");
  if (f.hiddenStatuses.includes("Merged")) terms.push("-is:merged");
  return terms.join(" ");
}
