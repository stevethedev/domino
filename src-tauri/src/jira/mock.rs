//! Phase 1 backend: serves the shared fixtures in fixtures/mock/ and evaluates
//! a tiny JQL subset (kept in sync with src/data/mockJql.ts).

use super::{and_filter, is_issue_key, strip_order_by, JiraBackend, JiraResult};
use crate::config::SiteConfig;
use async_trait::async_trait;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const ACME: &str = include_str!("../../../fixtures/mock/acme.json");
const PARTNER: &str = include_str!("../../../fixtures/mock/partner.json");
const LINK_TYPES: &str = include_str!("../../../fixtures/mock/linkTypes.json");
/// Descriptions by site and key, apart from the issues: Jira searches don't return them either.
const DESCRIPTIONS: &str = include_str!("../../../fixtures/mock/descriptions.json");

pub(crate) struct MockBackend {
    sites: HashMap<&'static str, Value>,
    link_types: Value,
    descriptions: Value,
    fail_sites: HashSet<String>,
}

impl MockBackend {
    /// `fail_sites` simulate outages (set via `DOMINO_MOCK_FAIL_SITES=partner,acme`). Fails only if
    /// the embedded fixtures aren't valid JSON.
    pub(crate) fn new(fail_sites: HashSet<String>) -> serde_json::Result<Self> {
        Ok(Self {
            sites: HashMap::from([("acme", serde_json::from_str(ACME)?), ("partner", serde_json::from_str(PARTNER)?)]),
            link_types: serde_json::from_str(LINK_TYPES)?,
            descriptions: serde_json::from_str(DESCRIPTIONS)?,
            fail_sites,
        })
    }

    pub(crate) fn from_env() -> serde_json::Result<Self> {
        Self::new(fail_sites_from_env())
    }

    fn site_data(&self, site: &SiteConfig) -> JiraResult<&Value> {
        if self.fail_sites.contains(&site.id) {
            return Err("Simulated outage (503 Service Unavailable)".into());
        }
        self.sites.get(site.id.as_str()).ok_or_else(|| format!("Could not connect to {}: no mock data for this site", site.base_url))
    }
}

/// The sites `DOMINO_MOCK_FAIL_SITES=partner,acme` says to fail (Jira and GitHub mocks alike).
pub(crate) fn fail_sites_from_env() -> HashSet<String> {
    std::env::var("DOMINO_MOCK_FAIL_SITES").unwrap_or_default().split(',').map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()).collect()
}

fn issues(data: &Value) -> impl Iterator<Item = &Value> {
    data.get("issues").and_then(Value::as_array).into_iter().flatten()
}

/// A string field at a JSON pointer ("/fields/parent/key"), or "" when it's missing.
fn str_at<'a>(v: &'a Value, pointer: &str) -> &'a str {
    v.pointer(pointer).and_then(Value::as_str).unwrap_or_default()
}

/// `s` without `prefix`, matched ignoring ASCII case.
fn strip_prefix_ignore_case<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    s.get(..prefix.len()).filter(|head| head.eq_ignore_ascii_case(prefix))?;
    s.get(prefix.len()..)
}

#[derive(Debug, PartialEq)]
enum Field {
    Project,
    Key,
    Parent,
    Status,
    IssueType,
    Priority,
    Assignee,
    StatusCategory,
    IssueLinkType,
}

#[derive(Debug, PartialEq)]
enum Clause {
    Match {
        field: Field,
        negate: bool,
        values: Vec<String>,
    },
    /// `field is [not] EMPTY`.
    Empty {
        field: Field,
        negate: bool,
    },
    /// Alternatives joined by OR (inside parentheses), each its own AND-list.
    Any(Vec<Vec<Self>>),
    /// Accepted but not evaluated: the fixtures have no dates, sprints, reporters or signed-in user.
    Ignored,
}

/// Each byte of `s` outside quoted text, with its index and the paren depth there (before a paren at
/// it counts). Text is quoted in `"` or `'`, where a backslash escapes the next character and the
/// other quote is just a character, as in Jira. Quotes, parens and separators are ASCII, so no byte
/// of a multi-byte character is taken for one.
fn unquoted(s: &str) -> impl Iterator<Item = (usize, u8, i32)> + '_ {
    let (mut depth, mut quote, mut escaped) = (0_i32, None::<u8>, false);
    s.bytes().enumerate().filter_map(move |(i, b)| {
        if escaped {
            escaped = false;
            return None;
        }
        match quote {
            Some(_) if b == b'\\' => escaped = true,
            Some(q) if b == q => quote = None,
            Some(_) => {}
            None if b == b'"' || b == b'\'' => quote = Some(b),
            None => {
                let at = depth;
                match b {
                    b'(' => depth += 1,
                    b')' => depth -= 1,
                    _ => {}
                }
                return Some((i, b, at));
            }
        }
        None
    })
}

/// Whether `s` is one parenthesized group: the "(" it starts with closes at its end.
fn is_group(s: &str) -> bool {
    s.starts_with('(') && unquoted(s).find(|&(_, b, depth)| b == b')' && depth == 1).is_some_and(|(i, ..)| i == s.len() - 1)
}

/// `s` without parentheses that wrap all of it, however many layers.
fn unwrap_parens(mut s: &str) -> &str {
    // "(a) and (b)" isn't one group: its first ")" closes early.
    while is_group(s) {
        s = s.get(1..s.len() - 1).unwrap_or_default().trim();
    }
    s
}

/// Splits on `word` (" and " / " or ", any case) at paren depth 0, outside quoted text.
fn split_top_level(s: &str, word: &[u8]) -> Vec<String> {
    let bytes = s.as_bytes();
    let mut start = 0_usize;
    let mut parts = Vec::new();
    // Split points sit on ASCII spaces, so every `get` below lands on a char boundary.
    for (i, _, depth) in unquoted(s) {
        if depth == 0 && i >= start && bytes.get(i..i + word.len()).is_some_and(|w| w.eq_ignore_ascii_case(word)) {
            parts.push(s.get(start..i).unwrap_or_default().trim().to_owned());
            start = i + word.len();
        }
    }
    parts.push(s.get(start..).unwrap_or_default().trim().to_owned());
    parts
}

/// Splits on AND at paren depth 0, outside quotes; nested groups without an OR of their own are flattened.
fn split_top_level_and(input: &str) -> Vec<String> {
    let normalized = input.split_whitespace().collect::<Vec<_>>().join(" ");
    split_top_level(unwrap_parens(&normalized), b" and ")
        .into_iter()
        .flat_map(|p| {
            let t = p.trim();
            if is_group(t) && split_top_level(unwrap_parens(t), b" or ").len() == 1 {
                split_top_level_and(t)
            } else {
                vec![t.to_owned()]
            }
        })
        .collect()
}

fn parse_jql(jql: &str) -> JiraResult<Vec<Clause>> {
    let body = strip_order_by(jql).trim();
    if body.is_empty() {
        return Ok(vec![]);
    }
    parse_and(body)
}

fn parse_and(body: &str) -> JiraResult<Vec<Clause>> {
    // OR binds looser than AND, so it splits first: `A OR B AND C` is `A OR (B AND C)`.
    let normalized = body.split_whitespace().collect::<Vec<_>>().join(" ");
    let branches = split_top_level(unwrap_parens(&normalized), b" or ");
    if branches.len() > 1 {
        return Ok(vec![Clause::Any(branches.iter().map(|b| parse_and(b)).collect::<JiraResult<Vec<_>>>()?)]);
    }
    split_top_level_and(body)
        .into_iter()
        .map(|raw| {
            let options = split_top_level(unwrap_parens(&raw), b" or ");
            if options.len() > 1 {
                return options.iter().map(|o| parse_and(o)).collect::<JiraResult<Vec<_>>>().map(Clause::Any);
            }
            parse_clause(&raw)
        })
        .collect()
}

fn parse_clause(raw: &str) -> JiraResult<Clause> {
    let unsupported = || {
        format!("Mock backend can't evaluate \"{raw}\" (supports project, key, parent, status, issuetype, priority, assignee, statusCategory, issueLinkType)")
    };
    let name_len = raw.bytes().take_while(|b| b.is_ascii_alphanumeric() || *b == b'_').count();
    // The name is ASCII, so `name_len` is a char boundary.
    let (name, rest) = raw.split_at_checked(name_len).ok_or_else(unsupported)?;
    let field_name = name.to_ascii_lowercase();
    let rest = rest.trim_start();
    let field = match field_name.as_str() {
        "project" => Field::Project,
        "key" => Field::Key,
        "parent" => Field::Parent,
        "status" => Field::Status,
        "issuetype" => Field::IssueType,
        "priority" => Field::Priority,
        "assignee" if !rest.to_ascii_lowercase().contains("currentuser()") => Field::Assignee,
        "statuscategory" => Field::StatusCategory,
        "issuelinktype" => Field::IssueLinkType,
        "updated" | "created" | "sprint" | "assignee" | "reporter" => return Ok(Clause::Ignored),
        _ => return Err(unsupported()),
    };
    if let Some(r) = strip_prefix_ignore_case(rest, "is") {
        let r = r.trim_start();
        let (negate, value) = strip_prefix_ignore_case(r, "not").map_or((false, r), |v| (true, v.trim_start()));
        return if value.eq_ignore_ascii_case("empty") || value.eq_ignore_ascii_case("null") {
            Ok(Clause::Empty { field, negate })
        } else {
            Err(unsupported())
        };
    }
    let in_list = strip_prefix_ignore_case(rest, "in").filter(|r| r.trim_start().starts_with('('));
    let (negate, list) = if let Some(r) = strip_prefix_ignore_case(rest, "not in") {
        (true, r.trim())
    } else if let Some(r) = in_list {
        (false, r.trim())
    } else if let Some(r) = rest.strip_prefix("!=") {
        (true, r.trim())
    } else if let Some(r) = rest.strip_prefix('=') {
        (false, r.trim())
    } else {
        return Err(unsupported());
    };
    let list = list.strip_prefix('(').and_then(|l| l.strip_suffix(')')).unwrap_or(list);
    let values = split_values(list).into_iter().map(|v| unquote(v.trim()).to_ascii_lowercase()).filter(|v| !v.is_empty()).collect();
    Ok(Clause::Match { field, negate, values })
}

/// A JQL value list split on its commas outside quoted text.
fn split_values(list: &str) -> Vec<&str> {
    let mut start = 0_usize;
    let mut values = Vec::new();
    // Commas are ASCII, so each split lands on a char boundary.
    for (i, ..) in unquoted(list).filter(|&(_, b, _)| b == b',') {
        values.push(list.get(start..i).unwrap_or_default());
        start = i + 1;
    }
    values.push(list.get(start..).unwrap_or_default());
    values
}

/// A JQL value without its quotes (either kind) and backslash escapes (`"In \"Review\""` is `In "Review"`).
fn unquote(v: &str) -> String {
    let inner = ['"', '\''].into_iter().find_map(|q| v.strip_prefix(q).and_then(|v| v.strip_suffix(q))).unwrap_or(v);
    let mut out = String::with_capacity(inner.len());
    let mut chars = inner.chars();
    while let Some(c) = chars.next() {
        out.push(if c == '\\' { chars.next().unwrap_or(c) } else { c });
    }
    out
}

fn matches(issue: &Value, clauses: &[Clause]) -> bool {
    clauses.iter().all(|c| match c {
        Clause::Ignored => true,
        Clause::Any(options) => options.iter().any(|o| matches(issue, o)),
        // As in Jira, a field with no value matches `is EMPTY` and nothing else: not even `not in (…)`.
        Clause::Empty { field, negate } => values_of(issue, field).is_empty() != *negate,
        Clause::Match { field, negate, values } => {
            let actual = values_of(issue, field);
            !actual.is_empty() && actual.iter().any(|a| values.iter().any(|v| v.eq_ignore_ascii_case(a))) != *negate
        }
    })
}

/// The field's values on the issue, leaving out empty ones.
fn values_of(issue: &Value, field: &Field) -> Vec<String> {
    let key = str_at(issue, "/key");
    {
        let category_id = issue.pointer("/fields/status/statusCategory/id").map(Value::to_string).unwrap_or_default();
        let actual: Vec<&str> = match field {
            Field::Project => vec![key.split('-').next().unwrap_or_default()],
            Field::Key => vec![key],
            Field::Parent => vec![str_at(issue, "/fields/parent/key")],
            Field::Status => vec![str_at(issue, "/fields/status/name")],
            Field::IssueType => vec![str_at(issue, "/fields/issuetype/name")],
            Field::Priority => vec![str_at(issue, "/fields/priority/name")],
            Field::Assignee => vec![str_at(issue, "/fields/assignee/accountId")],
            Field::StatusCategory => {
                vec![str_at(issue, "/fields/status/statusCategory/name"), str_at(issue, "/fields/status/statusCategory/key"), &category_id]
            }
            Field::IssueLinkType => issue
                .pointer("/fields/issuelinks")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                // Jira matches the directional description ("blocks" / "is blocked by"), not the type name.
                .map(|l| str_at(l, if l.get("outwardIssue").is_some() { "/type/outward" } else { "/type/inward" }))
                .collect(),
        };
        actual.into_iter().filter(|a| !a.is_empty()).map(str::to_owned).collect()
    }
}

#[async_trait]
impl JiraBackend for MockBackend {
    async fn search(&self, site: &SiteConfig, jql: &str, max_results: Option<usize>) -> JiraResult<Vec<Value>> {
        let data = self.site_data(site)?;
        let clauses = parse_jql(jql)?;
        Ok(issues(data).filter(|i| matches(i, &clauses)).take(max_results.unwrap_or(usize::MAX)).cloned().collect())
    }

    async fn count(&self, site: &SiteConfig, jql: &str) -> JiraResult<u64> {
        Ok(self.search(site, jql, None).await?.len() as u64)
    }

    async fn epic(&self, site: &SiteConfig, key: &str, filter: Option<&str>) -> JiraResult<Value> {
        let epic = self.issue(site, key).await?;
        if str_at(&epic, "/fields/issuetype/name") != "Epic" {
            return Err(format!("{key} is not an epic"));
        }
        let children = self.search(site, &and_filter(&format!("parent = {key}"), filter), None).await?;
        Ok(json!({ "epic": epic, "children": children }))
    }

    async fn issue(&self, site: &SiteConfig, key: &str) -> JiraResult<Value> {
        if !is_issue_key(key) {
            return Err(format!("\"{key}\" is not a valid issue key"));
        }
        let data = self.site_data(site)?;
        issues(data)
            .find(|i| str_at(i, "/key") == key)
            .cloned()
            .ok_or_else(|| format!("Issue {key} does not exist or you do not have permission to see it"))
    }

    async fn description(&self, site: &SiteConfig, key: &str) -> JiraResult<Value> {
        self.issue(site, key).await?;
        Ok(self.descriptions.get(site.id.as_str()).and_then(|d| d.get(key)).cloned().unwrap_or(Value::Null))
    }

    async fn remote_links(&self, site: &SiteConfig, key: &str) -> JiraResult<Vec<Value>> {
        let data = self.site_data(site)?;
        Ok(data.get("remoteLinks").and_then(|links| links.get(key)).and_then(Value::as_array).cloned().unwrap_or_default())
    }

    async fn link_types(&self, site: &SiteConfig) -> JiraResult<Value> {
        self.site_data(site)?;
        Ok(self.link_types.clone())
    }

    async fn myself(&self, site: &SiteConfig) -> JiraResult<Value> {
        Ok(self.site_data(site)?.get("myself").cloned().unwrap_or(Value::Null))
    }

    async fn status_history(&self, site: &SiteConfig, issue_ids: &[String]) -> JiraResult<Value> {
        let logs = self.site_data(site)?.get("changelogs");
        let found: Vec<Value> = issue_ids
            .iter()
            .filter_map(|id| logs.and_then(|l| l.get(id)).map(|h| json!({ "issueId": id, "changeHistories": h })))
            .collect();
        Ok(json!({ "issueChangeLogs": found }))
    }

    async fn statuses(&self, site: &SiteConfig) -> JiraResult<Value> {
        Ok(self.site_data(site)?.get("statuses").cloned().unwrap_or(Value::Null))
    }

    async fn priorities(&self, site: &SiteConfig) -> JiraResult<Vec<Value>> {
        Ok(self.site_data(site)?.get("priorities").and_then(Value::as_array).cloned().unwrap_or_default())
    }

    /// The issue types the project's fixtures use, each allowed any of the site's statuses.
    async fn project_statuses(&self, site: &SiteConfig, project: &str) -> JiraResult<Value> {
        let data = self.site_data(site)?;
        let statuses = data.get("statuses").cloned().unwrap_or_else(|| json!([]));
        let prefix = format!("{project}-");
        let mut types: Vec<&str> = issues(data)
            .filter(|i| str_at(i, "/key").starts_with(&prefix))
            .map(|i| str_at(i, "/fields/issuetype/name"))
            .filter(|t| !t.is_empty())
            .collect();
        types.sort_unstable();
        types.dedup();
        Ok(Value::Array(types.into_iter().map(|name| json!({ "name": name, "statuses": statuses })).collect()))
    }

    /// Everyone assigned one of the project's fixture tickets, in any status.
    async fn assignable_users(&self, site: &SiteConfig, project: &str) -> JiraResult<Vec<Value>> {
        let prefix = format!("{project}-");
        let mut found: Vec<Value> = Vec::new();
        for i in issues(self.site_data(site)?).filter(|i| str_at(i, "/key").starts_with(&prefix)) {
            let Some(u) = i.pointer("/fields/assignee").filter(|u| u.get("accountId").is_some()) else { continue };
            if !found.iter().any(|f| f["accountId"] == u["accountId"]) {
                found.push(u.clone());
            }
        }
        found.truncate(crate::jira::USER_SEARCH_MAX);
        Ok(found)
    }

    /// The fixtures' assignees, reporters and signed-in user whose name or email contains `query` (any case).
    async fn find_users(&self, site: &SiteConfig, query: &str) -> JiraResult<Vec<Value>> {
        if !crate::jira::is_user_query(query) {
            return Err("A user search needs a name".into());
        }
        let data = self.site_data(site)?;
        let q = query.to_lowercase();
        let people = issues(data)
            .flat_map(|i| [i.pointer("/fields/assignee"), i.pointer("/fields/reporter")])
            .chain([data.get("myself")])
            .flatten()
            .filter(|u| u.get("accountId").and_then(Value::as_str).is_some());
        let mut found: Vec<Value> = Vec::new();
        for u in people {
            let matches = ["/displayName", "/emailAddress"].iter().any(|p| str_at(u, p).to_lowercase().contains(&q));
            if matches && !found.iter().any(|f| f["accountId"] == u["accountId"]) {
                found.push(u.clone());
            }
        }
        found.truncate(crate::jira::USER_SEARCH_MAX);
        Ok(found)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{DominoConfig, SEED_CONFIG};

    fn cfg() -> DominoConfig {
        serde_json::from_str(SEED_CONFIG).unwrap()
    }

    #[test]
    fn parses_supported_jql() {
        assert_eq!(
            parse_jql("project in (CORE, web) ORDER BY rank").unwrap(),
            vec![Clause::Match { field: Field::Project, negate: false, values: vec!["core".into(), "web".into()] }]
        );
        assert_eq!(parse_jql("parent = CORE-1 and key in (A-1)").unwrap().len(), 2);
        let preset = parse_jql(
            r#"(project in (CORE, WEB)) AND statusCategory != Done AND issueLinkType in (blocks, "is blocked by") AND updated >= -30d"#,
        )
        .unwrap();
        assert_eq!(preset.len(), 4);
        assert_eq!(preset[1], Clause::Match { field: Field::StatusCategory, negate: true, values: vec!["done".into()] });
        assert_eq!(preset[3], Clause::Ignored);
        assert_eq!(
            parse_jql(r#"status not in ("In \"Review\"", Done)"#).unwrap(),
            vec![Clause::Match { field: Field::Status, negate: true, values: vec![r#"in "review""#.into(), "done".into()] }]
        );
        assert_eq!(
            parse_jql(r#"status in ("Ready, waiting", "Say \"a, b\"", Done)"#).unwrap(),
            vec![Clause::Match {
                field: Field::Status,
                negate: false,
                values: vec!["ready, waiting".into(), r#"say "a, b""#.into(), "done".into()]
            }]
        );
        parse_jql("labels = x").unwrap_err();
        parse_jql("assignee is someone").unwrap_err();
    }

    #[test]
    fn evaluates_or_is_empty_and_assignees_as_jira_does() {
        let issue =
            |key: &str, account: Option<&str>| json!({ "key": key, "fields": { "assignee": account.map(|a| json!({ "accountId": a })) } });
        let all = [issue("A-1", Some("ann")), issue("A-2", Some("bob")), issue("A-3", None)];
        let keys = |jql: &str| -> Vec<String> {
            let clauses = parse_jql(jql).unwrap();
            all.iter().filter(|i| matches(i, &clauses)).map(|i| str_at(i, "/key").to_owned()).collect()
        };
        assert_eq!(keys(r#"assignee not in ("ann")"#), ["A-2"], "not in leaves out empty fields, as Jira does");
        assert_eq!(keys(r#"(assignee not in ("ann") OR assignee is EMPTY)"#), ["A-2", "A-3"]);
        assert_eq!(keys("assignee is not EMPTY"), ["A-1", "A-2"]);
        assert_eq!(keys("project = A AND (key = A-1 OR key = A-3)"), ["A-1", "A-3"]);
        assert_eq!(keys("assignee = currentUser()").len(), 3, "ignored: the fixtures have no signed-in user");
    }

    #[test]
    fn an_escaped_quote_does_not_end_a_string() {
        assert_eq!(parse_jql(r#"project = CORE AND status not in ("Needs \"review") AND priority = High"#).unwrap().len(), 3);
        assert_eq!(split_top_level_and(r#"(status = "a \")") AND priority = High"#), vec![r#"status = "a \")""#, "priority = High"]);
        assert_eq!(
            parse_jql(r#"status = "a \" or b""#).unwrap(),
            vec![Clause::Match { field: Field::Status, negate: false, values: vec![r#"a " or b"#.into()] }]
        );
    }

    #[test]
    fn reads_single_quoted_values_either_quote_holding_the_other() {
        let status = |v: &str| Clause::Match { field: Field::Status, negate: false, values: vec![v.into()] };
        let high = Clause::Match { field: Field::Priority, negate: false, values: vec!["high".into()] };
        assert_eq!(parse_jql("status = 'Done'").unwrap(), vec![status("done")]);
        assert_eq!(parse_jql(r"status = 'it\'s' AND priority = High").unwrap(), vec![status("it's"), high]);
        // An OR, AND, comma or parenthesis inside a single-quoted value is just text.
        assert_eq!(
            parse_jql(r#"status in ('Ready, waiting', 'a) b', "c 'd") AND priority = 'x or y'"#).unwrap(),
            vec![
                Clause::Match { field: Field::Status, negate: false, values: vec!["ready, waiting".into(), "a) b".into(), "c 'd".into()] },
                Clause::Match { field: Field::Priority, negate: false, values: vec!["x or y".into()] },
            ]
        );
        assert_eq!(
            split_top_level_and(r#"(status = 'a and b') AND priority = 'say "hi" and go'"#),
            vec!["status = 'a and b'", r#"priority = 'say "hi" and go'"#]
        );
    }

    #[test]
    fn a_negated_clause_does_not_match_a_ticket_without_the_field_as_jira_does_not() {
        let none = json!({ "key": "CORE-1", "fields": {} });
        for jql in ["priority != Low", "priority not in (Low)", "priority in (Low)"] {
            assert!(!matches(&none, &parse_jql(jql).unwrap()), "{jql}");
        }
    }

    #[test]
    fn binds_and_tighter_than_or_as_jql_does() {
        let core1 = json!({ "key": "CORE-1", "fields": {} });
        let m = |jql: &str| matches(&core1, &parse_jql(jql).unwrap());
        assert!(m("key = CORE-1 OR key = CORE-2 AND project = NOPE"));
        assert!(!m("(key = CORE-1 OR key = CORE-2) AND project = NOPE"));
        // Inside a group too: its OR isn't flattened into the AND around it.
        assert!(m("project = CORE AND (key = CORE-1 OR key = CORE-2 AND project = NOPE)"));
    }

    #[tokio::test]
    async fn evaluates_status_type_priority_and_category_ids() {
        let b = MockBackend::new(HashSet::new()).unwrap();
        let c = cfg();
        let acme = c.site("acme").unwrap();
        let all = b.search(acme, "", None).await.unwrap();
        let count = |pred: &dyn Fn(&Value) -> bool| all.iter().filter(|i| pred(i)).count();
        let b = &b;
        let found = |jql: &'static str| async move { b.search(acme, jql, None).await.unwrap().len() };
        assert_eq!(found("statusCategory not in (3)").await, count(&|i| str_at(i, "/fields/status/statusCategory/key") != "done"));
        assert_eq!(found(r#"status not in ("In Progress")"#).await, count(&|i| str_at(i, "/fields/status/name") != "In Progress"));
        assert_eq!(found("issuetype not in (Epic)").await, count(&|i| str_at(i, "/fields/issuetype/name") != "Epic"));
        assert_eq!(found("priority in (Medium)").await, count(&|i| str_at(i, "/fields/priority/name") == "Medium"));
        assert!(found("statusCategory not in (3)").await < all.len(), "the fixtures have done tickets");
    }

    #[tokio::test]
    async fn evaluates_status_category_and_link_type() {
        let b = MockBackend::new(HashSet::new()).unwrap();
        let c = cfg();
        let acme = c.site("acme").unwrap();
        let open_blockers = b
            .search(acme, r#"(project in (CORE, WEB)) AND statusCategory != Done AND issueLinkType in (blocks, "is blocked by")"#, None)
            .await
            .unwrap();
        let keys: Vec<&str> = open_blockers.iter().map(|i| i["key"].as_str().unwrap()).collect();
        assert!(keys.contains(&"CORE-11") && keys.contains(&"WEB-2"));
        assert!(!keys.contains(&"CORE-12"), "Done issues are excluded");
        assert!(!keys.contains(&"WEB-3"), "issues with only duplicate links are excluded");
        let blockers_only = b.search(acme, "issueLinkType = blocks", None).await.unwrap();
        assert!(blockers_only.iter().all(|i| i["key"] != "WEB-2"), "WEB-2 is only blocked, never blocks");
    }

    #[tokio::test]
    async fn serves_fixtures_by_site() {
        let b = MockBackend::new(HashSet::new()).unwrap();
        let c = cfg();
        let acme = c.site("acme").unwrap();
        let partner = c.site("partner").unwrap();
        assert_eq!(b.search(acme, "project in (CORE, WEB)", None).await.unwrap().len(), 17);
        assert_eq!(b.issue(acme, "CORE-7").await.unwrap()["fields"]["summary"], "Rate limiter for public API");
        assert_eq!(b.issue(partner, "CORE-7").await.unwrap()["fields"]["summary"], "Partner onboarding checklist");
        let epic = b.epic(acme, "CORE-1", None).await.unwrap();
        assert_eq!(epic["children"].as_array().unwrap().len(), 4);
        let filtered = b.epic(acme, "CORE-1", Some("project = WEB")).await.unwrap();
        assert_eq!(filtered["children"].as_array().unwrap().len(), 2);
        assert_eq!(b.remote_links(partner, "PAY-3").await.unwrap().len(), 1);
        assert_eq!(b.description(acme, "CORE-7").await.unwrap()["type"], "doc");
        assert_eq!(b.description(acme, "CORE-10").await.unwrap(), Value::Null, "no description");
        assert!(b.description(acme, "CORE-999").await.is_err(), "unknown issues fail like Jira");
        assert_eq!(b.search(acme, "key in (CORE-7, WEB-1)", Some(1)).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn serves_status_history_and_statuses() {
        let b = MockBackend::new(HashSet::new()).unwrap();
        let c = cfg();
        let partner = c.site("partner").unwrap();
        let pay1 = b.issue(partner, "PAY-1").await.unwrap();
        let id = pay1["id"].as_str().unwrap().to_owned();
        let v = b.status_history(partner, &[id.clone(), "999".into()]).await.unwrap();
        let logs = v["issueChangeLogs"].as_array().unwrap();
        assert_eq!(logs.len(), 1);
        assert_eq!(logs[0]["issueId"], id.as_str());
        assert!(pay1["fields"]["resolutiondate"].is_string());
        let statuses = b.statuses(partner).await.unwrap();
        assert_ne!(statuses.as_array().map(Vec::len), Some(0), "the fixture lists statuses");
    }

    #[tokio::test]
    async fn serves_a_projects_issue_types_with_the_sites_statuses() {
        let b = MockBackend::new(HashSet::new()).unwrap();
        let c = cfg();
        let types = b.project_statuses(c.site("acme").unwrap(), "WEB").await.unwrap();
        let types = types.as_array().unwrap();
        assert!(!types.is_empty());
        assert!(types.iter().all(|t| t["statuses"].as_array().is_some_and(|s| !s.is_empty())));
        let none = b.project_statuses(c.site("acme").unwrap(), "NOPE").await.unwrap();
        assert_eq!(none, json!([]));
    }

    #[tokio::test]
    async fn lists_a_projects_assignees() {
        let b = MockBackend::new(HashSet::new()).unwrap();
        let c = cfg();
        let users = b.assignable_users(c.site("partner").unwrap(), "PAY").await.unwrap();
        assert!(users.iter().any(|u| u["displayName"] == "Noor Haddad"));
        assert!(b.assignable_users(c.site("acme").unwrap(), "NOPE").await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn finds_the_sites_users_by_name() {
        let b = MockBackend::new(HashSet::new()).unwrap();
        let c = cfg();
        let found = b.find_users(c.site("partner").unwrap(), "noor").await.unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0]["displayName"], "Noor Haddad");
        assert!(b.find_users(c.site("acme").unwrap(), "Noor Haddad").await.unwrap().is_empty(), "she's only on Partner");
    }

    #[tokio::test]
    async fn rejects_a_user_search_the_live_backend_would() {
        let b = MockBackend::new(HashSet::new()).unwrap();
        let c = cfg();
        let site = c.site("partner").unwrap();
        for query in ["", "   ", &"n".repeat(256)] {
            assert!(b.find_users(site, query).await.is_err(), "{query:?} is no name to look up");
        }
        assert!(b.find_users(site, &"n".repeat(255)).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn serves_the_signed_in_user_and_reporters() {
        let b = MockBackend::new(HashSet::new()).unwrap();
        let c = cfg();
        for id in ["acme", "partner"] {
            let me = b.myself(c.site(id).unwrap()).await.unwrap();
            assert_eq!(me["accountId"], "acc-jonas-berg", "{id}");
        }
        b.health(c.site("acme").unwrap()).await.unwrap();
        let web1 = b.issue(c.site("acme").unwrap(), "WEB-1").await.unwrap();
        assert_eq!(web1["fields"]["reporter"]["accountId"], "acc-jonas-berg");
    }

    #[tokio::test]
    async fn fails_for_unknown_and_simulated_sites() {
        let b = MockBackend::new(HashSet::from(["partner".to_owned()])).unwrap();
        let c = cfg();
        b.health(c.site("acme").unwrap()).await.unwrap();
        assert!(b.health(c.site("partner").unwrap()).await.unwrap_err().contains("Simulated outage"));
        assert!(b.health(c.site("legacy").unwrap()).await.unwrap_err().contains("no mock data"));
    }
}
