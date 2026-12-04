import { NO_PRIORITY, type IssueFilters } from "../graph/visible";
import type { StatusCategory } from "../graph/types";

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

/**
 * JQL leaving out what the filters hide, or "" for none. Assignees are left out: the filters name
 * them, and JQL wants account ids. `priority not in (…)` also drops tickets with no priority, so it
 * is only written when the filters hide those too.
 */
export function narrowJql(f: IssueFilters): string {
  const clauses: string[] = [];
  const categories = f.hiddenCategories.flatMap((c) => CATEGORY_ID[c] ?? []);
  if (categories.length) clauses.push(`statusCategory not in (${categories.join(", ")})`);
  if (f.hiddenStatuses.length) clauses.push(notIn("status", f.hiddenStatuses));
  if (f.hiddenTypes.length) clauses.push(notIn("issuetype", f.hiddenTypes));
  const priorities = f.hiddenPriorities.filter((p) => p !== NO_PRIORITY);
  if (priorities.length && f.hiddenPriorities.includes(NO_PRIORITY)) clauses.push(notIn("priority", priorities));
  return clauses.join(" AND ");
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
