/** One-click queries for the top bar. Each is ANDed onto every selected site's "Always filter by" JQL. */
export type JqlPreset = { id: string; label: string; jql: string };

export const JQL_PRESETS: readonly JqlPreset[] = [
  {
    id: "open-blockers",
    label: "Open with blocking links (30 days)",
    jql: 'statusCategory != Done AND issueLinkType in (blocks, "is blocked by") AND updated >= -30d',
  },
  { id: "open-recent", label: "Open, updated in 14 days", jql: "statusCategory != Done AND updated >= -14d" },
  { id: "sprint", label: "Open in current sprint", jql: "sprint in openSprints() AND statusCategory != Done" },
  { id: "mine", label: "Assigned to me, not done", jql: "assignee = currentUser() AND statusCategory != Done" },
  { id: "all", label: "Everything the site filter allows", jql: "" },
];

export const DEFAULT_PRESET_ID = "open-blockers";

export const presetById = (id: string | undefined): JqlPreset => JQL_PRESETS.find((p) => p.id === id) ?? JQL_PRESETS[0];

const ORDER_BY = /^order\s+by\s/i;

/**
 * The JQL split at its ORDER BY, found outside quoted text (in `"` or `'`, where a backslash escapes
 * the next character and the other quote is just a character).
 */
export function splitOrderBy(jql: string): [where: string, orderBy: string] {
  const t = jql.trim();
  // The quote that opened the string we're in, if any.
  let quote: string | null = null;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (quote && c === "\\") i++;
    else if (quote) quote = c === quote ? null : quote;
    else if (c === '"' || c === "'") quote = c;
    else if ((i === 0 || /\s/.test(t[i - 1])) && ORDER_BY.test(t.slice(i))) return [t.slice(0, i).trim(), t.slice(i).trim()];
  }
  return [t, ""];
}

/** `key in (...)`, limited by the site's filter: tickets the filter excludes aren't returned. */
export const keysJql = (keys: readonly string[], filter?: string): string => combineJql(filter ?? "", `key in (${keys.join(",")})`);

/**
 * `(base) AND (query)`. Both sides are parenthesized because Jira's AND binds tighter than OR:
 * without them, `project = A AND x OR y` would match `y` across the whole site. ORDER BY is
 * lifted out of both sides (the query's wins) since it can't appear inside parentheses.
 */
export function combineJql(base: string, query: string): string {
  const [b, bOrder] = splitOrderBy(base);
  const [q, qOrder] = splitOrderBy(query);
  const where = b && q ? `(${b}) AND (${q})` : b || q;
  return [where, qOrder || bOrder].filter(Boolean).join(" ");
}
