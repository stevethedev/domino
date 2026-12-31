//! Raw GitHub data access (issues and pull requests) over the GraphQL API. Like `jira`, values are
//! passed through as JSON: the webview maps GitHub's nodes onto its Jira-shaped model. Only the
//! fixed queries in `github/queries/` are ever sent; the webview supplies variables, never GraphQL.

pub(crate) mod http;
pub(crate) mod mock;

use crate::config::SiteConfig;
use async_trait::async_trait;
use serde::Serialize;
use serde_json::Value;

pub(crate) type GitHubResult<T> = Result<T, String>;

const ISSUE_FRAGMENTS: &str = include_str!("github/queries/issue_fragments.graphql");
const PULL_FRAGMENTS: &str = include_str!("github/queries/pull_fragments.graphql");
const SEARCH: &str = include_str!("github/queries/search.graphql");
const SUB_ISSUES: &str = include_str!("github/queries/sub_issues.graphql");
const VIEWER: &str = include_str!("github/queries/viewer.graphql");
const COUNT: &str = include_str!("github/queries/count.graphql");

/// Most keys looked up in one request (each is its own aliased field).
pub(crate) const KEY_BATCH: usize = 50;

/// One search's results, with how many the search matched in all (GitHub returns at most 1,000 of them).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub(crate) struct SearchPage {
    pub nodes: Vec<Value>,
    /// The search's `issueCount`, when it gave one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
}

#[async_trait]
pub(crate) trait GitHubBackend: Send + Sync {
    /// Issues and pull requests matching a GitHub search, paging until done or `max_results` is
    /// reached, with how many it matched in all.
    async fn search_page(&self, site: &SiteConfig, query: &str, max_results: Option<usize>) -> GitHubResult<SearchPage>;
    /// The search's issues and pull requests alone (the tests' shorthand).
    #[cfg(test)]
    async fn search(&self, site: &SiteConfig, query: &str, max_results: Option<usize>) -> GitHubResult<Vec<Value>> {
        Ok(self.search_page(site, query, max_results).await?.nodes)
    }
    /// How many issues and pull requests a GitHub search matches, without fetching them.
    async fn count(&self, site: &SiteConfig, query: &str) -> GitHubResult<u64>;
    /// Issues and pull requests by key (`owner/repo#12`), each with the key it was asked for as `requestedKey`
    /// (a renamed repo or moved issue answers under another). Ones that don't exist, or can't be seen, are left out.
    async fn issues(&self, site: &SiteConfig, keys: &[String]) -> GitHubResult<Vec<Value>>;
    /// Every sub-issue of the issue `key`.
    async fn sub_issues(&self, site: &SiteConfig, key: &str) -> GitHubResult<Vec<Value>>;
    /// The signed-in user (`login`, `name`, `avatarUrl`).
    async fn viewer(&self, site: &SiteConfig) -> GitHubResult<Value>;
    /// Ok when the host is reachable and the token works.
    async fn health(&self, site: &SiteConfig) -> GitHubResult<()> {
        self.viewer(site).await.map(|_| ())
    }
}

/// An issue or pull request, parsed from its key `owner/repo#number`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct IssueRef<'a> {
    pub owner: &'a str,
    pub repo: &'a str,
    pub number: u32,
}

/// GitHub's rules: owners are 1-39 letters, digits and inner dashes; repos are 1-100 letters, digits,
/// `.`, `_` and `-` (but not `.` or `..`). Numbers are positive and fit GraphQL's 32-bit `Int`.
pub(crate) fn parse_key(key: &str) -> Option<IssueRef<'_>> {
    let (path, number) = key.split_once('#')?;
    let (owner, repo) = path.split_once('/')?;
    let owner_ok = (1..=39).contains(&owner.len())
        && owner.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && !owner.starts_with('-')
        && !owner.ends_with('-');
    let repo_ok = (1..=100).contains(&repo.len())
        && repo.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        && repo != "."
        && repo != "..";
    let number_ok = (1..=10).contains(&number.len()) && number.bytes().all(|b| b.is_ascii_digit());
    let number = number.parse::<u32>().ok().filter(|n| number_ok && *n > 0 && i32::try_from(*n).is_ok())?;
    (owner_ok && repo_ok).then_some(IssueRef { owner, repo, number })
}

pub(crate) fn check_key(key: &str) -> GitHubResult<IssueRef<'_>> {
    parse_key(key).ok_or_else(|| format!("\"{key}\" is not a valid GitHub issue key (expected owner/repo#123)"))
}

pub(crate) fn search_query() -> String {
    format!("{SEARCH}\n{ISSUE_FRAGMENTS}\n{PULL_FRAGMENTS}")
}

pub(crate) fn sub_issues_query() -> String {
    format!("{SUB_ISSUES}\n{ISSUE_FRAGMENTS}")
}

pub(crate) const fn count_query() -> &'static str {
    COUNT
}

pub(crate) const fn viewer_query() -> &'static str {
    VIEWER
}

/// An `Issue` field some servers don't have (older GitHub Enterprise Server), asked for in a fragment
/// of its own so that a query can be sent without it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum OptionalField {
    /// `status`, the native issue status (the `IssueStatus` fragment).
    Status,
    /// `issueFieldValues`, the organization's issue fields (the `IssueFieldValues` fragment).
    IssueFields,
}

impl OptionalField {
    pub(crate) const ALL: [Self; 2] = [Self::Status, Self::IssueFields];

    /// The field's name on `Issue`, as a server that lacks it names it in its error.
    pub(crate) const fn name(self) -> &'static str {
        match self {
            Self::Status => "status",
            Self::IssueFields => "issueFieldValues",
        }
    }

    const fn fragment(self) -> &'static str {
        match self {
            Self::Status => "fragment IssueStatus on Issue {",
            Self::IssueFields => "fragment IssueFieldValues on Issue {",
        }
    }
}

/// The query with each field's fragment's selection swapped for `__typename`, for a server whose
/// `Issue` lacks them. The spreads stay, so it still parses.
pub(crate) fn without_fields(query: &str, fields: &[OptionalField]) -> String {
    fields.iter().fold(query.to_owned(), |q, f| without_fragment(&q, f.fragment()))
}

fn without_fragment(query: &str, fragment: &str) -> String {
    let Some((before, after)) = query.split_once(fragment) else { return query.to_owned() };
    let mut depth = 1;
    let close = after.char_indices().find_map(|(i, c)| {
        depth += match c {
            '{' => 1,
            '}' => -1,
            _ => 0,
        };
        (depth == 0).then_some(i)
    });
    close.and_then(|i| after.get(i..)).map_or_else(|| query.to_owned(), |rest| format!("{before}{fragment}\n  __typename\n{rest}"))
}

/// One aliased `repository(...) { issueOrPullRequest(...) }` field per key (`k0`, `k1`, ...). Keys go
/// in as variables (`$o0`, `$r0`, `$n0`, ...), never into the query text.
pub(crate) fn issues_query(count: usize) -> String {
    let vars: Vec<String> = (0..count).map(|i| format!("$o{i}: String!, $r{i}: String!, $n{i}: Int!")).collect();
    let fields: Vec<String> = (0..count)
        .map(|i| {
            format!(
                "  k{i}: repository(owner: $o{i}, name: $r{i}) {{ issueOrPullRequest(number: $n{i}) {{ ...IssueTicket ...PullTicket }} }}"
            )
        })
        .collect();
    format!("query Issues({}) {{\n{}\n}}\n{ISSUE_FRAGMENTS}\n{PULL_FRAGMENTS}", vars.join(", "), fields.join("\n"))
}

/// The variables for `issues_query`.
pub(crate) fn issues_variables(refs: &[IssueRef<'_>]) -> Value {
    let mut vars = serde_json::Map::new();
    for (i, r) in refs.iter().enumerate() {
        vars.insert(format!("o{i}"), r.owner.into());
        vars.insert(format!("r{i}"), r.repo.into());
        vars.insert(format!("n{i}"), r.number.into());
    }
    Value::Object(vars)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_keys() {
        assert_eq!(parse_key("acme/web#42"), Some(IssueRef { owner: "acme", repo: "web", number: 42 }));
        assert_eq!(parse_key("a-b/x.y_z-1#1").map(|r| r.repo), Some("x.y_z-1"));
    }

    #[test]
    fn rejects_malformed_and_injected_keys() {
        for bad in [
            "",
            "acme/web",
            "acme#1",
            "acme/web#",
            "acme/web#0",
            "acme/web#-1",
            "acme/web#2147483648",
            "acme/web#12345678901",
            "-acme/web#1",
            "acme-/web#1",
            "ac me/web#1",
            "acme/../x#1",
            "acme/..#1",
            "acme/web/x#1",
            "acme/web#1#2",
            "acme/we\"b#1",
            "CORE-1",
        ] {
            assert_eq!(parse_key(bad), None, "{bad}");
        }
        assert!(check_key("../admin").unwrap_err().contains("owner/repo#123"));
    }

    #[test]
    fn every_query_uses_each_fragment_it_sends() {
        // GraphQL rejects a document with an unused fragment.
        for q in [search_query(), issues_query(2)] {
            for f in [
                "IssueTicket",
                "PullTicket",
                "LinkedIssue",
                "LinkedPull",
                "References",
                "PullReferences",
                "IssueStatus",
                "IssueFieldValues",
            ] {
                assert!(q.contains(&format!("...{f}")), "{f} unused");
            }
        }
        let sub = sub_issues_query();
        assert!(!sub.contains("fragment PullTicket") && sub.contains("...IssueTicket"));
    }

    #[test]
    fn issue_status_can_be_left_out_and_the_query_still_uses_its_fragment() {
        for q in [search_query(), issues_query(2), sub_issues_query()] {
            assert!(q.contains("status {"), "the status is asked for");
            let stripped = without_fields(&q, &[OptionalField::Status]);
            assert!(!stripped.contains("status {") && !stripped.contains("category"), "{stripped}");
            assert!(stripped.contains("fragment IssueStatus on Issue {\n  __typename\n}"), "{stripped}");
            assert!(stripped.contains("...IssueStatus") && stripped.contains("fragment LinkedIssue on Issue"));
            assert!(stripped.contains("issueFieldValues("), "issue fields are still asked for");
        }
        assert_eq!(without_fields(count_query(), &OptionalField::ALL), count_query());
    }

    #[test]
    fn issue_fields_can_be_left_out_alone_or_with_the_status() {
        for q in [search_query(), issues_query(2), sub_issues_query()] {
            assert!(q.contains("issueFieldValues("), "issue fields are asked for");
            let stripped = without_fields(&q, &[OptionalField::IssueFields]);
            assert!(!stripped.contains("issueFieldValues") && !stripped.contains("IssueFieldSingleSelect"), "{stripped}");
            assert!(stripped.contains("fragment IssueFieldValues on Issue {\n  __typename\n}") && stripped.contains("...IssueFieldValues"));
            assert!(stripped.contains("status {"), "the status is still asked for");
            let both = without_fields(&q, &OptionalField::ALL);
            assert!(!both.contains("issueFieldValues") && !both.contains("status {"), "{both}");
        }
    }

    #[test]
    fn pull_request_fragments_alias_state() {
        // Issue.state (IssueState) and PullRequest.state (PullRequestState) can't share a response
        // name: GraphQL rejects the document even though the fragments never both match.
        for fragments in [ISSUE_FRAGMENTS, PULL_FRAGMENTS] {
            for block in fragments.split("fragment ").filter(|b| b.contains(" on PullRequest ")) {
                // Top-level fields only: `milestone { state }` is a MilestoneState on both types.
                assert!(!block.lines().any(|l| l == "  state"), "unaliased state in {}", block.lines().next().unwrap_or_default());
                assert!(block.contains("pullState: state"), "{}", block.lines().next().unwrap_or_default());
            }
        }
    }

    #[test]
    fn timelines_report_whether_they_were_cut_short_and_include_disconnections() {
        for (fragments, name) in [(ISSUE_FRAGMENTS, "References"), (PULL_FRAGMENTS, "PullReferences")] {
            let block = fragments.split("fragment ").find(|b| b.starts_with(name)).unwrap();
            assert!(block.contains("pageInfo") && block.contains("hasNextPage"), "{name}");
            assert!(block.contains("... on DisconnectedEvent"), "{name}");
        }
        for (fragments, name) in [(ISSUE_FRAGMENTS, "IssueTicket"), (PULL_FRAGMENTS, "PullTicket")] {
            let block = fragments.split("fragment ").find(|b| b.starts_with(name)).unwrap();
            assert!(
                block.contains("timelineItems(first: 100, itemTypes: [CROSS_REFERENCED_EVENT, CONNECTED_EVENT, DISCONNECTED_EVENT])"),
                "{name}"
            );
            assert!(block.lines().any(|l| l.trim() == "body"), "{name} fetches the raw Markdown body");
        }
    }

    #[test]
    fn issue_lookups_pass_keys_as_variables() {
        let refs = [parse_key("acme/web#42").unwrap(), parse_key("acme/api#7").unwrap()];
        let q = issues_query(refs.len());
        assert!(q.starts_with("query Issues($o0: String!, $r0: String!, $n0: Int!, $o1: String!, $r1: String!, $n1: Int!)"));
        assert!(q.contains("k1: repository(owner: $o1, name: $r1) { issueOrPullRequest(number: $n1)"));
        assert!(!q.contains("acme"));
        assert_eq!(issues_variables(&refs), serde_json::json!({ "o0": "acme", "r0": "web", "n0": 42, "o1": "acme", "r1": "api", "n1": 7 }));
    }
}
