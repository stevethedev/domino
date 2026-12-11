// The JQL subset the mock backends understand. Kept in sync with src-tauri/src/jira/mock.rs.
//   Evaluated: project, key, parent, status, issuetype, priority, assignee (by account id),
//   statusCategory (by name, key or id), issueLinkType, each with = / != / in / not in / is [not] EMPTY
//   Accepted but ignored (fixtures have no such data): updated, created, sprint, reporter, and
//   assignee = currentUser()
//   Clauses are joined by AND, and within parentheses by OR. ORDER BY is ignored. Values are bare,
//   or quoted in " or ' (a backslash escaping the next character).
import type { RawIssue } from "./jiraTypes";
import { splitOrderBy } from "./jqlPresets";

type Field = "project" | "key" | "parent" | "status" | "issuetype" | "priority" | "assignee" | "statuscategory" | "issuelinktype";
type MockClause =
  | { field: Field; negate: boolean; values: string[] }
  | { field: Field; negate: boolean; empty: true }
  | { field: "ignored" }
  | { field: "any"; options: MockClause[][] };

const EVALUATED: ReadonlySet<string> = new Set<Field>([
  "project",
  "key",
  "parent",
  "status",
  "issuetype",
  "priority",
  "assignee",
  "statuscategory",
  "issuelinktype",
]);
const isEvaluated = (f: string): f is Field => EVALUATED.has(f);
const IGNORED = new Set(["updated", "created", "sprint", "reporter"]);

/**
 * Each index of `s` outside quoted text, with the paren depth there (before a paren at it counts).
 * Text is quoted in `"` or `'`, where a backslash escapes the next character and the other quote is
 * just a character, as in Jira.
 */
function* unquoted(s: string): Generator<readonly [index: number, depth: number]> {
  let depth = 0;
  // The quote that opened the string we're in, if any.
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else {
      yield [i, depth];
      if (c === "(") depth++;
      else if (c === ")") depth--;
    }
  }
}

/** `s` split on `word` (" or ", " and ", any case) at paren depth 0, outside quoted text. */
function splitTopLevel(s: string, word: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (const [i, depth] of unquoted(s)) {
    if (depth === 0 && i >= start && s.slice(i, i + word.length).toLowerCase() === word) {
      parts.push(s.slice(start, i));
      start = i + word.length;
    }
  }
  parts.push(s.slice(start));
  return parts.map((p) => p.trim());
}

/** Splits on OR at paren depth 0, outside quoted text; one part when there's none. */
const splitTopLevelOr = (s: string): string[] => splitTopLevel(s, " or ");

/** The JQL on one line, without the parentheses around all of it. */
function unwrapped(input: string): string {
  let s = input.replace(/\s+/g, " ").trim();
  while (isGroup(s)) s = s.slice(1, -1).trim();
  return s;
}

/**
 * Splits on AND at paren depth 0, outside quoted text; unwraps fully parenthesized groups without an
 * OR of their own.
 */
export function splitTopLevelAnd(input: string): string[] {
  return splitTopLevel(unwrapped(input), " and ").flatMap((t) =>
    isGroup(t) && splitTopLevelOr(unwrapped(t)).length === 1 ? splitTopLevelAnd(t) : [t],
  );
}

/** Whether `s` is one parenthesized group: the "(" it starts with closes at its end. */
function isGroup(s: string): boolean {
  if (!s.startsWith("(")) return false;
  for (const [i, depth] of unquoted(s)) if (s[i] === ")" && depth === 1) return i === s.length - 1;
  return false;
}

/** A JQL value list split on its commas outside quoted text. */
function splitValues(list: string): string[] {
  const values: string[] = [];
  let start = 0;
  for (const [i] of unquoted(list))
    if (list[i] === ",") {
      values.push(list.slice(start, i));
      start = i + 1;
    }
  return [...values, list.slice(start)];
}

export function parseMockJql(jql: string): MockClause[] {
  const [body] = splitOrderBy(jql);
  return body ? parseAnd(body) : [];
}

function parseAnd(body: string): MockClause[] {
  // OR binds looser than AND, so it splits first: `A OR B AND C` is `A OR (B AND C)`.
  const branches = splitTopLevelOr(unwrapped(body));
  if (branches.length > 1) return [{ field: "any", options: branches.map(parseAnd) }];
  return splitTopLevelAnd(body).map((raw) => {
    const options = splitTopLevelOr(unwrapped(raw));
    return options.length > 1 ? { field: "any", options: options.map(parseAnd) } : parseClause(raw);
  });
}

function parseClause(raw: string): MockClause {
  const m = /^(\w+)\s*(not in|in|!=|>=|<=|=|>|<|is not|is|~)\s*([\s\S]+)$/i.exec(raw);
  const field = m?.[1].toLowerCase();
  if (!m || !field || !(isEvaluated(field) || IGNORED.has(field))) {
    throw new Error(
      `Mock backend can't evaluate "${raw}" (supports project, key, parent, status, issuetype, priority, assignee, statusCategory, issueLinkType)`,
    );
  }
  // The fixtures have no signed-in user, so an assignee clause naming one goes unevaluated.
  if (!isEvaluated(field) || (field === "assignee" && /currentuser\(\)/i.test(m[3]))) return { field: "ignored" };
  const op = m[2].toLowerCase();
  if (op === "is" || op === "is not") {
    if (!/^(empty|null)$/i.test(m[3].trim())) throw new Error(`Mock backend can't evaluate "${raw}"`);
    return { field, negate: op === "is not", empty: true };
  }
  if (!["=", "!=", "in", "not in"].includes(op)) throw new Error(`Mock backend can't evaluate "${raw}"`);
  const list = op.endsWith("in") ? m[3].trim().replace(/^\(|\)$/g, "") : m[3];
  return {
    field,
    negate: op === "!=" || op === "not in",
    values: splitValues(list)
      .map((v) =>
        v
          .trim()
          .replace(/^(["'])([\s\S]*)\1$/, "$2")
          .replace(/\\(.)/g, "$1")
          .toLowerCase(),
      )
      .filter(Boolean),
  };
}

export function matchesMockJql(issue: RawIssue, clauses: readonly MockClause[]): boolean {
  return clauses.every((c) => {
    if (c.field === "ignored") return true;
    if (c.field === "any") return c.options.some((o) => matchesMockJql(issue, o));
    let actual: string[];
    switch (c.field) {
      case "project":
        actual = [issue.key.split("-")[0]];
        break;
      case "key":
        actual = [issue.key];
        break;
      case "parent":
        actual = [issue.fields.parent?.key ?? ""];
        break;
      case "status":
        actual = issue.fields.status?.name ? [issue.fields.status.name] : [];
        break;
      case "issuetype":
        actual = issue.fields.issuetype?.name ? [issue.fields.issuetype.name] : [];
        break;
      case "priority":
        actual = issue.fields.priority?.name ? [issue.fields.priority.name] : [];
        break;
      case "assignee":
        actual = issue.fields.assignee?.accountId ? [issue.fields.assignee.accountId] : [];
        break;
      case "statuscategory": {
        const cat = issue.fields.status?.statusCategory;
        actual = cat ? [cat.name, cat.key, String(cat.id)] : [];
        break;
      }
      case "issuelinktype":
        // Jira matches the directional description ("blocks" / "is blocked by"), not the type name.
        actual = (issue.fields.issuelinks ?? []).map((l) => (l.outwardIssue ? l.type.outward : l.type.inward));
        break;
    }
    const values = actual.filter(Boolean);
    // As in Jira, a field with no value matches `is EMPTY` and nothing else: not even `not in (…)`.
    if ("empty" in c) return (values.length === 0) !== c.negate;
    if (values.length === 0) return false;
    const hit = values.some((a) => c.values.includes(a.toLowerCase()));
    return c.negate ? !hit : hit;
  });
}
