//! Raw, Jira-shaped data access. Values are passed through as JSON so the
//! webview receives exactly what Jira REST v3 returns.

pub(crate) mod http;
pub(crate) mod mock;
pub(crate) mod oauth;

use crate::config::SiteConfig;
use async_trait::async_trait;
use serde_json::Value;

pub(crate) type JiraResult<T> = Result<T, String>;

#[async_trait]
pub(crate) trait JiraBackend: Send + Sync {
    /// Issues matching `jql`, paging until done or `max_results` is reached.
    async fn search(&self, site: &SiteConfig, jql: &str, max_results: Option<usize>) -> JiraResult<Vec<Value>>;
    /// About how many issues match `jql`, without fetching them (`POST /rest/api/3/search/approximate-count`).
    async fn count(&self, site: &SiteConfig, jql: &str) -> JiraResult<u64>;
    /// `{ "epic": Issue, "children": [Issue] }`. `filter` (JQL) is `ANDed` onto `parent = KEY`.
    async fn epic(&self, site: &SiteConfig, key: &str, filter: Option<&str>) -> JiraResult<Value>;
    async fn issue(&self, site: &SiteConfig, key: &str) -> JiraResult<Value>;
    /// The issue's description as Atlassian Document Format, or `null` when it has none. Fetched
    /// on its own (not with searches), when the details panel opens.
    async fn description(&self, site: &SiteConfig, key: &str) -> JiraResult<Value>;
    async fn remote_links(&self, site: &SiteConfig, key: &str) -> JiraResult<Vec<Value>>;
    /// `{ "issueLinkTypes": [...] }`
    async fn link_types(&self, site: &SiteConfig) -> JiraResult<Value>;
    /// Ok when the site is reachable and credentials work.
    async fn health(&self, site: &SiteConfig) -> JiraResult<()> {
        self.myself(site).await.map(|_| ())
    }
    /// `GET /rest/api/3/myself`: the signed-in user on this site (`accountId`, `displayName`, ...).
    async fn myself(&self, site: &SiteConfig) -> JiraResult<Value>;
    /// `{ "issueChangeLogs": [...] }` with status changes for these issue ids, all pages merged.
    async fn status_history(&self, site: &SiteConfig, issue_ids: &[String]) -> JiraResult<Value>;
    /// `GET /rest/api/3/status`: every status with its category.
    async fn statuses(&self, site: &SiteConfig) -> JiraResult<Value>;
    /// Every priority (`id`, `name`, `iconUrl`, ...), in the site's configured order: most severe first.
    async fn priorities(&self, site: &SiteConfig) -> JiraResult<Vec<Value>>;
    /// `GET /rest/api/3/project/{key}/statuses`: the project's issue types, each with the statuses it can be in.
    async fn project_statuses(&self, site: &SiteConfig, project: &str) -> JiraResult<Value>;
    /// `GET /rest/api/3/user/search`: up to [`USER_SEARCH_MAX`] users whose name or email matches `query`.
    async fn find_users(&self, site: &SiteConfig, query: &str) -> JiraResult<Vec<Value>>;
    /// `GET /rest/api/3/user/assignable/search`: up to [`USER_SEARCH_MAX`] users who can be assigned the project's tickets.
    async fn assignable_users(&self, site: &SiteConfig, project: &str) -> JiraResult<Vec<Value>>;
}

/// The most users one [`JiraBackend::find_users`] returns: as many, and the answer may be cut short.
pub(crate) const USER_SEARCH_MAX: usize = 100;

/// A name to look up: not blank, and short enough for a Jira display name.
pub(crate) fn is_user_query(s: &str) -> bool {
    !s.trim().is_empty() && s.chars().count() <= 255
}

/// The JQL before any `ORDER BY` outside quoted text (in `"` or `'`, where a backslash escapes the
/// next character and the other quote is just a character), with any whitespace around the keywords,
/// like the TS `combineJql`.
pub(crate) fn strip_order_by(jql: &str) -> &str {
    let bytes = jql.as_bytes();
    let is_ws = |i: usize| bytes.get(i).is_some_and(u8::is_ascii_whitespace);
    let at_word = |i: usize, word: &[u8]| bytes.get(i..i + word.len()).is_some_and(|w| w.eq_ignore_ascii_case(word));
    let skip_ws = |mut i: usize| {
        while is_ws(i) {
            i += 1;
        }
        i
    };
    // The quote that opened the string we're in, if any.
    let (mut quote, mut escaped) = (None::<u8>, false);
    for (i, &b) in bytes.iter().enumerate() {
        if escaped {
            escaped = false;
            continue;
        }
        match (quote, b) {
            (Some(_), b'\\') => escaped = true,
            (Some(q), _) if b == q => quote = None,
            (None, b'"' | b'\'') => quote = Some(b),
            _ => {}
        }
        let starts_clause = i == 0 || is_ws(i - 1);
        if quote.is_some() || !starts_clause || !at_word(i, b"order") {
            continue;
        }
        let by = skip_ws(i + 5);
        if by > i + 5 && at_word(by, b"by") && is_ws(by + 2) {
            // `i` starts an ASCII keyword, so it's a char boundary and `get` succeeds.
            return jql.get(..i).map_or(jql, str::trim_end);
        }
    }
    jql
}

/// `clause AND (filter)`, or just `clause` when there's no filter. The filter's ORDER BY is
/// dropped, since ORDER BY can't appear inside parentheses.
pub(crate) fn and_filter(clause: &str, filter: Option<&str>) -> String {
    filter.map(|f| strip_order_by(f).trim()).filter(|f| !f.is_empty()).map_or_else(|| clause.to_owned(), |f| format!("{clause} AND ({f})"))
}

pub(crate) fn is_issue_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 20 && s.bytes().all(|b| b.is_ascii_digit())
}

/// A project key as Jira allows it (`CORE`, `WEB2`, `MY_PROJ`), so it's safe in a URL path.
pub(crate) fn is_project_key(s: &str) -> bool {
    s.len() <= 255
        && s.chars().next().is_some_and(|c| c.is_ascii_uppercase())
        && s.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}

pub(crate) fn is_issue_key(s: &str) -> bool {
    let Some((proj, num)) = s.split_once('-') else { return false };
    proj.chars().next().is_some_and(|c| c.is_ascii_uppercase())
        && proj.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
        && !num.is_empty()
        && num.chars().all(|c| c.is_ascii_digit())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_order_by_accepts_any_whitespace() {
        assert_eq!(strip_order_by("project = A\tORDER\n BY rank"), "project = A");
        assert_eq!(strip_order_by("ORDER BY rank"), "");
        assert_eq!(strip_order_by("project = A"), "project = A");
        assert_eq!(strip_order_by("reorder = x"), "reorder = x");
        assert_eq!(strip_order_by("summary = orderly"), "summary = orderly");
        // Only an ORDER BY outside quoted text, where an escaped quote doesn't end the string.
        let quoted = r#"project = CORE AND summary ~ "please order by rank""#;
        assert_eq!(strip_order_by(quoted), quoted);
        assert_eq!(strip_order_by(r#"summary ~ "a \" order by x" ORDER BY rank"#), r#"summary ~ "a \" order by x""#);
        // A single-quoted string too, where a double quote is just a character.
        assert_eq!(strip_order_by(r#"status = 'Needs 12" bolt' ORDER BY updated"#), r#"status = 'Needs 12" bolt'"#);
        assert_eq!(strip_order_by("summary ~ 'please order by rank'"), "summary ~ 'please order by rank'");
    }

    #[test]
    fn and_filter_parenthesizes_and_drops_order_by() {
        assert_eq!(
            and_filter("parent = A-1", Some("project = A OR project = B ORDER BY rank")),
            "parent = A-1 AND (project = A OR project = B)"
        );
        assert_eq!(and_filter("parent = A-1", Some("  ")), "parent = A-1");
        assert_eq!(and_filter("parent = A-1", Some("ORDER BY rank")), "parent = A-1");
        assert_eq!(and_filter("parent = A-1", None), "parent = A-1");
    }
}
