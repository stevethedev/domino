//! GitHub's GraphQL API, on github.com (`https://api.github.com/graphql`) or GitHub Enterprise
//! Server (`{host}/api/graphql`), with a personal access token from the keychain.
//!
//! - Searches page with cursors; issues by key are fetched in aliased batches.
//! - 429, 502, 503 and rate-limited 403s are retried, honoring Retry-After and x-ratelimit-reset.
//! - Error messages never include the token or request headers.

use super::{
    check_key, count_query, issues_query, issues_variables, search_query, sub_issues_query, viewer_query, without_fields, GitHubBackend,
    GitHubResult, IssueRef, OptionalField, SearchPage, KEY_BATCH,
};
use crate::config::{SiteAuth, SiteConfig, SiteKind};
use crate::jira::oauth::truncate;
use crate::secrets::SecretStore;
use async_trait::async_trait;
use reqwest::header::HeaderMap;
use reqwest::StatusCode;
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Search results per page. Each result brings its links along, so pages are kept smallish.
const PAGE_SIZE: usize = 50;
/// A runaway pager stops here (GitHub's search returns at most 1000 results anyway).
const MAX_PAGES: usize = 40;
const MAX_RETRIES: u32 = 3;
const MAX_RETRY_WAIT: Duration = Duration::from_secs(30);

pub(crate) struct GitHubHttp {
    http: reqwest::Client,
    secrets: Arc<dyn SecretStore>,
    /// Base for retry backoff; shortened in tests.
    backoff: Duration,
    /// The `Issue` fields each GraphQL endpoint lacks (older GitHub Enterprise Server): queries there
    /// leave them out. By endpoint, not site: editing a site's URL keeps its id.
    missing_fields: Mutex<HashSet<(String, OptionalField)>>,
}

/// Where a site's GraphQL API lives: github.com's and GHE.com's (data residency) on their own `api.`
/// host, Enterprise Server's under /api.
fn endpoint(site: &SiteConfig) -> String {
    let base = site.base_url.trim_end_matches('/');
    let host = base.strip_prefix("https://").unwrap_or(base).to_ascii_lowercase();
    match host.as_str() {
        "github.com" | "www.github.com" | "api.github.com" => "https://api.github.com/graphql".to_owned(),
        h if h.ends_with(".ghe.com") => format!("https://api.{}/graphql", h.strip_prefix("api.").unwrap_or(h)),
        _ => format!("{base}/api/graphql"),
    }
}

/// How long GitHub asks us to wait, if it says: Retry-After, or (with no requests left) until x-ratelimit-reset.
fn requested_wait(headers: &HeaderMap) -> Option<Duration> {
    let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<u64>().ok());
    if let Some(secs) = header("retry-after") {
        return Some(Duration::from_secs(secs));
    }
    if header("x-ratelimit-remaining") == Some(0) {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
        return header("x-ratelimit-reset").map(|reset| Duration::from_secs(reset.saturating_sub(now)));
    }
    None
}

impl GitHubHttp {
    pub(crate) fn new(http: reqwest::Client, secrets: Arc<dyn SecretStore>) -> Self {
        Self { http, secrets, backoff: Duration::from_secs(1), missing_fields: Mutex::default() }
    }

    #[cfg(test)]
    const fn with_backoff(mut self, d: Duration) -> Self {
        self.backoff = d;
        self
    }

    fn token(&self, site: &SiteConfig) -> GitHubResult<String> {
        match (&site.kind, &site.auth) {
            (SiteKind::GitHub, SiteAuth::GitHubToken { secret_ref }) => self.secrets.get(secret_ref),
            _ => Err(format!("{} is not a GitHub site", site.label)),
        }
    }

    fn missing_fields(&self, site: &SiteConfig) -> Vec<OptionalField> {
        let missing = self.missing_fields.lock().unwrap_or_else(PoisonError::into_inner);
        let url = endpoint(site);
        OptionalField::ALL.into_iter().filter(|f| missing.contains(&(url.clone(), *f))).collect()
    }

    /// Runs one query and returns its `data`. With `allow_missing`, errors that only say something
    /// wasn't found (a deleted issue, a repo the token can't see) leave that field null instead of failing.
    /// A server without one of the optional `Issue` fields is asked again without it, and from then on
    /// never asked for it.
    async fn graphql(&self, site: &SiteConfig, query: &str, variables: Value, allow_missing: bool) -> GitHubResult<Value> {
        let mut missing = self.missing_fields(site);
        loop {
            let sent: Cow<'_, str> = if missing.is_empty() { query.into() } else { without_fields(query, &missing).into() };
            let reply = self.post(site, &sent, &variables).await?;
            // A server validates the whole query at once, so one reply names every field it lacks. Each
            // round leaves out at least one more, so this ends.
            let rejected: Vec<OptionalField> =
                OptionalField::ALL.into_iter().filter(|f| !missing.contains(f) && rejects_field(&reply, *f)).collect();
            if rejected.is_empty() {
                return data_of(site, reply, allow_missing);
            }
            let mut known = self.missing_fields.lock().unwrap_or_else(PoisonError::into_inner);
            for f in &rejected {
                log::info!("{}: no Issue.{} on this server, leaving it out", site.id, f.name());
                known.insert((endpoint(site), *f));
            }
            drop(known);
            missing.extend(rejected);
        }
    }

    /// Sends one query, retrying rate limits, and returns the reply to a successful request.
    async fn post(&self, site: &SiteConfig, query: &str, variables: &Value) -> GitHubResult<Value> {
        let token = self.token(site)?;
        let url = endpoint(site);
        let body = json!({ "query": query, "variables": variables });
        let mut attempt = 0;
        loop {
            let res = self
                .http
                .post(&url)
                .bearer_auth(&token)
                .header(reqwest::header::ACCEPT, "application/json")
                .json(&body)
                .send()
                .await
                .map_err(|e| {
                    if e.is_timeout() {
                        format!("{} timed out", site.label)
                    } else {
                        format!("Could not reach {}: {}", site.base_url, e.without_url())
                    }
                })?;
            let status = res.status();
            let wait = requested_wait(res.headers());
            let retryable = matches!(status, StatusCode::TOO_MANY_REQUESTS | StatusCode::BAD_GATEWAY | StatusCode::SERVICE_UNAVAILABLE)
                || (status == StatusCode::FORBIDDEN && wait.is_some());
            // A wait longer than we'd sit through (an exhausted hourly limit) fails now rather than spin.
            if retryable && attempt < MAX_RETRIES && !wait.is_some_and(|w| w > MAX_RETRY_WAIT) {
                let wait = wait.unwrap_or_else(|| self.backoff * 2_u32.pow(attempt));
                attempt += 1;
                log::warn!("{} rate limited ({}), retry {attempt} in {wait:?}", site.id, status.as_u16());
                tokio::time::sleep(wait).await;
                continue;
            }
            let reply: Value = res.json().await.unwrap_or(Value::Null);
            if !status.is_success() {
                return Err(describe_error(site, status, &reply, wait));
            }
            return Ok(reply);
        }
    }

    async fn search_all(&self, site: &SiteConfig, q: &str, max: Option<usize>) -> GitHubResult<SearchPage> {
        let limit = max.unwrap_or(usize::MAX);
        if limit == 0 {
            return Ok(SearchPage { nodes: Vec::new(), total: None }); // GitHub rejects `first: 0`
        }
        let query = search_query();
        let mut out = Vec::new();
        let mut total = None;
        let mut after: Option<String> = None;
        for _ in 0..MAX_PAGES {
            let first = PAGE_SIZE.min(limit - out.len());
            let data = self.graphql(site, &query, json!({ "q": q, "first": first, "after": after }), false).await?;
            let conn = data.get("search").unwrap_or(&Value::Null);
            total = total.or_else(|| conn.get("issueCount").and_then(Value::as_u64));
            out.extend(nodes_of(conn)); // a page can be all hidden nodes and still have more after it
            let prev = after.take();
            after = next_cursor(conn);
            if after.is_none() || after == prev || out.len() >= limit {
                break;
            }
        }
        out.truncate(limit);
        Ok(SearchPage { nodes: out, total })
    }
}

/// The non-null nodes of a connection (search results can include nulls for things we can't see).
fn nodes_of(conn: &Value) -> Vec<Value> {
    conn.get("nodes").and_then(Value::as_array).into_iter().flatten().filter(|n| n.is_object()).cloned().collect()
}

/// The cursor for the next page, while there is one.
fn next_cursor(conn: &Value) -> Option<String> {
    let page = conn.get("pageInfo")?;
    if page.get("hasNextPage").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    page.get("endCursor").and_then(Value::as_str).map(String::from)
}

/// Whether the reply rejects the query for asking for `field` on `Issue`, which the server doesn't have.
fn rejects_field(reply: &Value, field: OptionalField) -> bool {
    reply.get("errors").and_then(Value::as_array).into_iter().flatten().any(|e| {
        let ext = e.get("extensions");
        let is = |k: &str, v: &str| ext.and_then(|x| x.get(k)).and_then(Value::as_str) == Some(v);
        is("code", "undefinedField") && is("typeName", "Issue") && is("fieldName", field.name())
    })
}

/// `data` from a 200 reply, unless it carries errors. With `allow_missing`, an error about one field
/// that's missing or can't be seen (a deleted issue, a repo behind SAML SSO the token isn't authorized
/// for) only leaves that field null.
fn data_of(site: &SiteConfig, reply: Value, allow_missing: bool) -> GitHubResult<Value> {
    let errors: Vec<&Value> = reply.get("errors").and_then(Value::as_array).into_iter().flatten().collect();
    let forgiven = |e: &Value| {
        let one_field = e.get("path").and_then(Value::as_array).is_some_and(|p| !p.is_empty());
        allow_missing && one_field && matches!(e.get("type").and_then(Value::as_str), Some("NOT_FOUND" | "FORBIDDEN"))
    };
    let fatal: Vec<&str> =
        errors.iter().filter(|e| !forgiven(e)).map(|e| e.get("message").and_then(Value::as_str).unwrap_or("unknown error")).collect();
    if !fatal.is_empty() {
        return Err(format!("{} returned an error: {}", site.label, truncate(&fatal.join("; "), 300)));
    }
    match reply {
        Value::Object(mut fields) => fields.remove("data").filter(Value::is_object),
        _ => None,
    }
    .ok_or_else(|| {
        log::warn!("{}: reply had no data", site.id);
        format!("{} returned a response Domino couldn't read", site.label)
    })
}

fn describe_error(site: &SiteConfig, status: StatusCode, detail: &Value, wait: Option<Duration>) -> String {
    let message = detail.get("message").and_then(Value::as_str).map(|m| format!(": {}", truncate(m, 300))).unwrap_or_default();
    let hint = match (status, wait) {
        (StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS, Some(w)) => {
            format!(" (rate limited; try again in about {} min)", w.as_secs().div_ceil(60).max(1))
        }
        (StatusCode::UNAUTHORIZED, _) => " (check the GitHub token)".to_owned(),
        (StatusCode::FORBIDDEN, None) => " (the token lacks permission)".to_owned(),
        (StatusCode::TOO_MANY_REQUESTS, None) => " (rate limited; try again shortly)".to_owned(),
        _ => String::new(),
    };
    format!("{} returned {}{hint}{message}", site.label, status.as_u16())
}

#[async_trait]
impl GitHubBackend for GitHubHttp {
    async fn search_page(&self, site: &SiteConfig, query: &str, max_results: Option<usize>) -> GitHubResult<SearchPage> {
        self.search_all(site, query, max_results).await
    }

    async fn count(&self, site: &SiteConfig, query: &str) -> GitHubResult<u64> {
        let data = self.graphql(site, count_query(), json!({ "q": query }), false).await?;
        data.pointer("/search/issueCount")
            .and_then(Value::as_u64)
            .ok_or_else(|| format!("{} didn't say how many tickets match", site.label))
    }

    async fn issues(&self, site: &SiteConfig, keys: &[String]) -> GitHubResult<Vec<Value>> {
        let refs = keys.iter().map(|k| check_key(k)).collect::<GitHubResult<Vec<IssueRef<'_>>>>()?;
        let mut out = Vec::new();
        for (batch, batch_keys) in refs.chunks(KEY_BATCH).zip(keys.chunks(KEY_BATCH)) {
            let data = self.graphql(site, &issues_query(batch.len()), issues_variables(batch), true).await?;
            for (i, key) in batch_keys.iter().enumerate() {
                if let Some(node) = data.pointer(&format!("/k{i}/issueOrPullRequest")).filter(|n| n.is_object()) {
                    // A renamed repo or moved issue answers under its new key: say which key was asked for.
                    let mut node = node.clone();
                    if let Some(fields) = node.as_object_mut() {
                        fields.insert("requestedKey".into(), key.as_str().into());
                    }
                    out.push(node);
                }
            }
        }
        Ok(out)
    }

    async fn sub_issues(&self, site: &SiteConfig, key: &str) -> GitHubResult<Vec<Value>> {
        let r = check_key(key)?;
        let query = sub_issues_query();
        let mut out = Vec::new();
        let mut after: Option<String> = None;
        for _ in 0..MAX_PAGES {
            let vars = json!({ "owner": r.owner, "repo": r.repo, "number": r.number, "after": after });
            let data = self.graphql(site, &query, vars, false).await?;
            let conn = data.pointer("/repository/issue/subIssues").unwrap_or(&Value::Null);
            out.extend(nodes_of(conn)); // a page can be all hidden nodes and still have more after it
            let prev = after.take();
            after = next_cursor(conn);
            if after.is_none() || after == prev {
                break;
            }
        }
        Ok(out)
    }

    async fn viewer(&self, site: &SiteConfig) -> GitHubResult<Value> {
        let data = self.graphql(site, viewer_query(), json!({}), false).await?;
        data.get("viewer").cloned().ok_or_else(|| format!("{} didn't say who the token belongs to", site.label))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::MemorySecrets;
    use wiremock::matchers::{body_partial_json, header, method, path};
    use wiremock::{Mock, MockServer, Request, Respond, ResponseTemplate};

    struct Fixture {
        server: MockServer,
        backend: GitHubHttp,
        site: SiteConfig,
    }

    async fn fixture() -> Fixture {
        let server = MockServer::start().await;
        let secrets: Arc<dyn SecretStore> = Arc::new(MemorySecrets::default());
        secrets.set("DOMINO_GITHUB_TOKEN", "ghp-secret").unwrap();
        // A GitHub Enterprise-style site (GraphQL under /api) on the plain-http mock server.
        let site: SiteConfig = serde_json::from_value(json!({
            "id": "gh", "kind": "github", "label": "GitHub", "baseUrl": server.uri(), "color": "#24292f", "enabled": true,
            "auth": { "type": "githubToken", "secretRef": "DOMINO_GITHUB_TOKEN" }
        }))
        .unwrap();
        let backend = GitHubHttp::new(reqwest::Client::new(), secrets).with_backoff(Duration::from_millis(1));
        Fixture { server, backend, site }
    }

    fn node(key: &str) -> Value {
        let (repo, number) = key.split_once('#').unwrap();
        json!({ "__typename": "Issue", "number": number.parse::<u32>().unwrap(), "title": key, "repository": { "nameWithOwner": repo } })
    }

    /// `node`, as `issues` answers it when asked for `requested`.
    fn answer(key: &str, requested: &str) -> Value {
        let mut n = node(key);
        n["requestedKey"] = requested.into();
        n
    }

    fn page(nodes: &[Value], next: Option<&str>) -> Value {
        json!({ "data": { "search": { "nodes": nodes, "pageInfo": { "hasNextPage": next.is_some(), "endCursor": next } } } })
    }

    #[test]
    fn github_com_uses_the_api_host() {
        let mut site: SiteConfig = serde_json::from_value(json!({
            "id": "gh", "kind": "github", "label": "GitHub", "baseUrl": "https://github.com", "color": "#24292f", "enabled": true,
            "auth": { "type": "githubToken", "secretRef": "T" }
        }))
        .unwrap();
        assert_eq!(endpoint(&site), "https://api.github.com/graphql");
        site.base_url = "https://ghe.acme.example".into();
        assert_eq!(endpoint(&site), "https://ghe.acme.example/api/graphql");
        for (base, api) in [
            ("https://www.github.com", "https://api.github.com/graphql"),
            ("https://api.github.com", "https://api.github.com/graphql"),
            ("https://acme.ghe.com", "https://api.acme.ghe.com/graphql"),
            ("https://api.acme.ghe.com", "https://api.acme.ghe.com/graphql"),
        ] {
            site.base_url = base.into();
            assert_eq!(endpoint(&site), api, "{base}");
        }
    }

    #[tokio::test]
    async fn counts_a_search_without_fetching_its_tickets() {
        let f = fixture().await;
        Mock::given(method("POST"))
            .and(path("/api/graphql"))
            .and(body_partial_json(json!({ "variables": { "q": "org:acme is:open" } })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "data": { "search": { "issueCount": 87 } } })))
            .mount(&f.server)
            .await;
        assert_eq!(f.backend.count(&f.site, "org:acme is:open").await.unwrap(), 87);
        let reqs = f.server.received_requests().await.unwrap();
        let body: Value = serde_json::from_slice(&reqs[0].body).unwrap();
        assert!(body["query"].as_str().unwrap().contains("query Count("));
    }

    #[tokio::test]
    async fn search_pages_with_cursors_and_a_bearer_token() {
        let f = fixture().await;
        Mock::given(method("POST"))
            .and(path("/api/graphql"))
            .and(header("authorization", "Bearer ghp-secret"))
            .and(body_partial_json(json!({ "variables": { "q": "org:acme", "after": "c2" } })))
            .respond_with(ResponseTemplate::new(200).set_body_json(page(&[node("acme/web#3")], None)))
            .mount(&f.server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/graphql"))
            .and(body_partial_json(json!({ "variables": { "q": "org:acme", "after": null } })))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(page(&[node("acme/web#1"), Value::Null, node("acme/web#2")], Some("c2"))),
            )
            .mount(&f.server)
            .await;
        let got = f.backend.search(&f.site, "org:acme", None).await.unwrap();
        let titles: Vec<_> = got.iter().map(|n| n["title"].as_str().unwrap().to_owned()).collect();
        assert_eq!(titles, ["acme/web#1", "acme/web#2", "acme/web#3"]);

        let reqs = f.server.received_requests().await.unwrap();
        let first: Value = serde_json::from_slice(&reqs[0].body).unwrap();
        assert!(first["query"].as_str().unwrap().starts_with("query Search("));
        assert_eq!(first["variables"]["first"], PAGE_SIZE);
    }

    #[tokio::test]
    async fn search_stops_at_max_results() {
        let f = fixture().await;
        Mock::given(method("POST"))
            .and(body_partial_json(json!({ "variables": { "first": 2 } })))
            .respond_with(ResponseTemplate::new(200).set_body_json(page(&[node("a/b#1"), node("a/b#2")], Some("more"))))
            .expect(1)
            .mount(&f.server)
            .await;
        assert_eq!(f.backend.search(&f.site, "repo:a/b", Some(2)).await.unwrap().len(), 2);
    }

    /// A server without issue statuses: it rejects any query asking for `Issue.status`.
    struct NoIssueStatus;

    impl Respond for NoIssueStatus {
        fn respond(&self, request: &Request) -> ResponseTemplate {
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            let asks = body["query"].as_str().unwrap().contains("status {");
            ResponseTemplate::new(200).set_body_json(if asks {
                json!({ "errors": [{
                    "path": ["fragment IssueStatus", "status"],
                    "extensions": { "code": "undefinedField", "typeName": "Issue", "fieldName": "status" },
                    "message": "Field 'status' doesn't exist on type 'Issue'"
                }] })
            } else {
                page(&[node("a/b#1")], None)
            })
        }
    }

    #[tokio::test]
    async fn a_server_without_issue_statuses_is_asked_again_without_them_and_then_never_for_them() {
        let f = fixture().await;
        Mock::given(method("POST")).respond_with(NoIssueStatus).mount(&f.server).await;
        assert_eq!(f.backend.search(&f.site, "repo:a/b", None).await.unwrap().len(), 1);
        assert_eq!(f.backend.search(&f.site, "repo:a/b", None).await.unwrap().len(), 1);
        let asked: Vec<bool> = f
            .server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .map(|r| serde_json::from_slice::<Value>(&r.body).unwrap()["query"].as_str().unwrap().contains("status {"))
            .collect();
        assert_eq!(asked, [true, false, false]);
    }

    /// A server without issue statuses or issue fields: it rejects a query asking for either, one at a time.
    struct NoStatusNorIssueFields;

    impl Respond for NoStatusNorIssueFields {
        fn respond(&self, request: &Request) -> ResponseTemplate {
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            let q = body["query"].as_str().unwrap();
            let rejected =
                [("status", "status {"), ("issueFieldValues", "issueFieldValues(")].into_iter().find(|(_, asks)| q.contains(asks));
            ResponseTemplate::new(200).set_body_json(rejected.map_or_else(
                || page(&[node("a/b#1")], None),
                |(field, _)| {
                    json!({ "errors": [{
                        "extensions": { "code": "undefinedField", "typeName": "Issue", "fieldName": field },
                        "message": format!("Field '{field}' doesn't exist on type 'Issue'")
                    }] })
                },
            ))
        }
    }

    #[tokio::test]
    async fn a_server_without_issue_fields_or_statuses_is_asked_again_without_each_and_then_never_for_them() {
        let f = fixture().await;
        Mock::given(method("POST")).respond_with(NoStatusNorIssueFields).mount(&f.server).await;
        assert_eq!(f.backend.search(&f.site, "repo:a/b", None).await.unwrap().len(), 1);
        assert_eq!(f.backend.search(&f.site, "repo:a/b", None).await.unwrap().len(), 1);
        let asked: Vec<(bool, bool)> = f
            .server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .map(|r| {
                let q = serde_json::from_slice::<Value>(&r.body).unwrap()["query"].as_str().unwrap().to_owned();
                (q.contains("status {"), q.contains("issueFieldValues("))
            })
            .collect();
        assert_eq!(asked, [(true, true), (false, true), (false, false), (false, false)]);
    }

    /// A server without issue statuses or issue fields that, like a real one, names both in one reply.
    struct NeitherAtOnce;

    impl Respond for NeitherAtOnce {
        fn respond(&self, request: &Request) -> ResponseTemplate {
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            let q = body["query"].as_str().unwrap();
            let errors: Vec<Value> = [("status", "status {"), ("issueFieldValues", "issueFieldValues(")]
                .into_iter()
                .filter(|(_, asks)| q.contains(asks))
                .map(|(field, _)| json!({ "extensions": { "code": "undefinedField", "typeName": "Issue", "fieldName": field } }))
                .collect();
            ResponseTemplate::new(200).set_body_json(if errors.is_empty() {
                page(&[node("a/b#1")], None)
            } else {
                json!({ "errors": errors })
            })
        }
    }

    #[tokio::test]
    async fn a_reply_naming_both_missing_fields_leaves_both_out_in_one_retry() {
        let f = fixture().await;
        Mock::given(method("POST")).respond_with(NeitherAtOnce).mount(&f.server).await;
        assert_eq!(f.backend.search(&f.site, "repo:a/b", None).await.unwrap().len(), 1);
        assert_eq!(f.backend.search(&f.site, "repo:a/b", None).await.unwrap().len(), 1);
        let asked: Vec<(bool, bool)> = f
            .server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .map(|r| {
                let q = serde_json::from_slice::<Value>(&r.body).unwrap()["query"].as_str().unwrap().to_owned();
                (q.contains("status {"), q.contains("issueFieldValues("))
            })
            .collect();
        assert_eq!(asked, [(true, true), (false, false), (false, false)]);
    }

    #[tokio::test]
    async fn a_site_moved_to_another_server_asks_that_one_for_issue_statuses() {
        let f = fixture().await;
        Mock::given(method("POST")).respond_with(NoIssueStatus).mount(&f.server).await;
        f.backend.search(&f.site, "repo:a/b", None).await.unwrap();
        // The same site (an edit keeps its id), now on a server that has statuses.
        let moved_to = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(page(&[node("a/b#1")], None)))
            .mount(&moved_to)
            .await;
        let moved = SiteConfig { base_url: moved_to.uri(), ..f.site.clone() };
        f.backend.search(&moved, "repo:a/b", None).await.unwrap();
        let reqs = moved_to.received_requests().await.unwrap();
        let query: Value = serde_json::from_slice(&reqs[0].body).unwrap();
        assert!(query["query"].as_str().unwrap().contains("status {"));
    }

    #[tokio::test]
    async fn other_undefined_fields_still_fail() {
        let f = fixture().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "errors": [{
                "extensions": { "code": "undefinedField", "typeName": "Issue", "fieldName": "issueType" },
                "message": "Field 'issueType' doesn't exist on type 'Issue'"
            }] })))
            .expect(1)
            .mount(&f.server)
            .await;
        assert!(f.backend.search(&f.site, "repo:a/b", None).await.unwrap_err().contains("issueType"));
    }

    #[tokio::test]
    async fn search_page_says_how_many_the_search_matched_in_all() {
        let f = fixture().await;
        let mut reply = page(&[node("a/b#1"), node("a/b#2")], Some("more"));
        reply["data"]["search"]["issueCount"] = json!(5000);
        Mock::given(method("POST")).respond_with(ResponseTemplate::new(200).set_body_json(reply)).mount(&f.server).await;
        let got = f.backend.search_page(&f.site, "repo:a/b", Some(2)).await.unwrap();
        assert_eq!((got.nodes.len(), got.total), (2, Some(5000)));
    }

    #[tokio::test]
    async fn a_zero_result_search_sends_nothing() {
        let f = fixture().await;
        assert!(f.backend.search(&f.site, "org:acme", Some(0)).await.unwrap().is_empty());
        assert!(f.server.received_requests().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn issues_skip_missing_ones_but_fail_on_other_errors() {
        let f = fixture().await;
        Mock::given(method("POST"))
            .and(body_partial_json(json!({ "variables": { "o0": "acme", "r0": "web", "n0": 42, "r1": "gone", "n1": 1 } })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": { "k0": { "issueOrPullRequest": node("acme/web#42") }, "k1": null },
                "errors": [
                    { "type": "NOT_FOUND", "path": ["k1"], "message": "Could not resolve to a Repository with the name 'acme/gone'." },
                ]
            })))
            .mount(&f.server)
            .await;
        let got = f.backend.issues(&f.site, &["acme/web#42".into(), "acme/gone#1".into()]).await.unwrap();
        assert_eq!(got, vec![answer("acme/web#42", "acme/web#42")]);

        Mock::given(method("POST"))
            .and(body_partial_json(json!({ "variables": { "r0": "bad" } })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": null, "errors": [{ "type": "INSUFFICIENT_SCOPES", "message": "Your token has not been granted the required scopes." }]
            })))
            .mount(&f.server)
            .await;
        let err = f.backend.issues(&f.site, &["acme/bad#1".into()]).await.unwrap_err();
        assert!(err.contains("required scopes"), "{err}");
    }

    #[tokio::test]
    async fn issues_behind_sso_are_left_out_but_query_wide_errors_fail() {
        let f = fixture().await;
        Mock::given(method("POST"))
            .and(body_partial_json(json!({ "variables": { "r0": "web", "r1": "secret" } })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": { "k0": { "issueOrPullRequest": node("acme/web#1") }, "k1": null },
                "errors": [{ "type": "FORBIDDEN", "path": ["k1"], "message": "Resource protected by organization SAML enforcement." }]
            })))
            .mount(&f.server)
            .await;
        let got = f.backend.issues(&f.site, &["acme/web#1".into(), "other/secret#2".into()]).await.unwrap();
        assert_eq!(got, vec![answer("acme/web#1", "acme/web#1")]);

        // Without a path, the error is about the whole query: it fails.
        Mock::given(method("POST"))
            .and(body_partial_json(json!({ "variables": { "r0": "denied" } })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": null, "errors": [{ "type": "FORBIDDEN", "message": "Token is not allowed" }]
            })))
            .mount(&f.server)
            .await;
        assert!(f.backend.issues(&f.site, &["acme/denied#1".into()]).await.unwrap_err().contains("not allowed"));
    }

    #[tokio::test]
    async fn an_exhausted_hourly_limit_fails_at_once_and_says_when_to_retry() {
        let f = fixture().await;
        let reset = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() + 3600;
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(403)
                    .insert_header("x-ratelimit-remaining", "0")
                    .insert_header("x-ratelimit-reset", reset.to_string().as_str())
                    .set_body_json(json!({ "message": "API rate limit exceeded" })),
            )
            .expect(1)
            .mount(&f.server)
            .await;
        let err = f.backend.viewer(&f.site).await.unwrap_err();
        assert!(err.contains("try again in about 60 min"), "{err}");
    }

    #[tokio::test]
    async fn issues_say_which_key_each_answers_even_when_github_answers_under_another() {
        let f = fixture().await;
        // acme/old#1 moved to acme/new#2 and acme/other#2 to acme/x#7: only the field alias pairs them.
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": { "k0": { "issueOrPullRequest": node("acme/new#2") }, "k1": { "issueOrPullRequest": node("acme/x#7") } }
            })))
            .mount(&f.server)
            .await;
        let got = f.backend.issues(&f.site, &["acme/old#1".into(), "acme/other#2".into()]).await.unwrap();
        assert_eq!(got, vec![answer("acme/new#2", "acme/old#1"), answer("acme/x#7", "acme/other#2")]);
    }

    #[tokio::test]
    async fn issues_are_fetched_in_batches() {
        let f = fixture().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "data": {} })))
            .expect(2)
            .mount(&f.server)
            .await;
        let keys: Vec<String> = (1..=KEY_BATCH + 1).map(|n| format!("acme/web#{n}")).collect();
        assert!(f.backend.issues(&f.site, &keys).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn sub_issues_page_through_the_connection() {
        let f = fixture().await;
        let conn = |nodes: &[Value], next: Option<&str>| json!({ "data": { "repository": { "issue": { "subIssues": { "nodes": nodes, "pageInfo": { "hasNextPage": next.is_some(), "endCursor": next } } } } } });
        Mock::given(method("POST"))
            .and(body_partial_json(json!({ "variables": { "owner": "acme", "repo": "web", "number": 1, "after": "p2" } })))
            .respond_with(ResponseTemplate::new(200).set_body_json(conn(&[node("acme/web#3")], None)))
            .mount(&f.server)
            .await;
        Mock::given(method("POST"))
            .and(body_partial_json(json!({ "variables": { "after": null } })))
            .respond_with(ResponseTemplate::new(200).set_body_json(conn(&[node("acme/web#2")], Some("p2"))))
            .mount(&f.server)
            .await;
        assert_eq!(f.backend.sub_issues(&f.site, "acme/web#1").await.unwrap(), vec![node("acme/web#2"), node("acme/web#3")]);
    }

    #[tokio::test]
    async fn a_page_of_only_hidden_nodes_doesnt_end_paging() {
        let f = fixture().await;
        let subs = |nodes: &[Value], next: Option<&str>| json!({ "data": { "repository": { "issue": { "subIssues": { "nodes": nodes, "pageInfo": { "hasNextPage": next.is_some(), "endCursor": next } } } } } });
        Mock::given(method("POST"))
            .and(body_partial_json(json!({ "variables": { "q": "org:acme", "after": null } })))
            .respond_with(ResponseTemplate::new(200).set_body_json(page(&[Value::Null, Value::Null], Some("c2"))))
            .mount(&f.server)
            .await;
        Mock::given(method("POST"))
            .and(body_partial_json(json!({ "variables": { "q": "org:acme", "after": "c2" } })))
            .respond_with(ResponseTemplate::new(200).set_body_json(page(&[node("acme/web#3")], None)))
            .mount(&f.server)
            .await;
        Mock::given(method("POST"))
            .and(body_partial_json(json!({ "variables": { "number": 1, "after": null } })))
            .respond_with(ResponseTemplate::new(200).set_body_json(subs(&[Value::Null], Some("p2"))))
            .mount(&f.server)
            .await;
        Mock::given(method("POST"))
            .and(body_partial_json(json!({ "variables": { "number": 1, "after": "p2" } })))
            .respond_with(ResponseTemplate::new(200).set_body_json(subs(&[node("acme/web#2")], None)))
            .mount(&f.server)
            .await;
        assert_eq!(f.backend.search(&f.site, "org:acme", None).await.unwrap(), vec![node("acme/web#3")]);
        assert_eq!(f.backend.sub_issues(&f.site, "acme/web#1").await.unwrap(), vec![node("acme/web#2")]);
    }

    struct LimitedOnce(std::sync::atomic::AtomicBool, u16);
    impl Respond for LimitedOnce {
        fn respond(&self, _: &Request) -> ResponseTemplate {
            if self.0.swap(false, std::sync::atomic::Ordering::SeqCst) {
                ResponseTemplate::new(self.1).insert_header("Retry-After", "0")
            } else {
                ResponseTemplate::new(200).set_body_json(json!({ "data": { "viewer": { "login": "octocat" } } }))
            }
        }
    }

    #[tokio::test]
    async fn retries_rate_limits() {
        for status in [429, 403] {
            let f = fixture().await;
            Mock::given(method("POST")).respond_with(LimitedOnce(true.into(), status)).expect(2).mount(&f.server).await;
            assert_eq!(f.backend.viewer(&f.site).await.unwrap()["login"], "octocat", "{status}");
        }
    }

    #[tokio::test]
    async fn a_forbidden_reply_without_a_wait_is_not_retried() {
        let f = fixture().await;
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(403).set_body_json(json!({ "message": "Resource not accessible by personal access token" })),
            )
            .expect(1)
            .mount(&f.server)
            .await;
        let err = f.backend.viewer(&f.site).await.unwrap_err();
        assert!(err.contains("403") && err.contains("not accessible"), "{err}");
    }

    #[tokio::test]
    async fn errors_are_descriptive_and_never_contain_the_token() {
        let f = fixture().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(401).set_body_json(json!({ "message": "Bad credentials" })))
            .mount(&f.server)
            .await;
        let err = f.backend.health(&f.site).await.unwrap_err();
        assert!(err.contains("401") && err.contains("GitHub token") && err.contains("Bad credentials"), "{err}");
        assert!(!err.contains("ghp-secret"));
    }

    #[tokio::test]
    async fn rejects_invalid_keys_and_jira_sites_before_any_request() {
        let f = fixture().await;
        f.backend.issues(&f.site, &["acme/web#1".into(), "../admin".into()]).await.unwrap_err();
        f.backend.sub_issues(&f.site, "acme/web#1/../x").await.unwrap_err();
        let mut jira = f.site.clone();
        jira.kind = SiteKind::Jira;
        assert!(f.backend.viewer(&jira).await.unwrap_err().contains("not a GitHub site"));
        assert!(f.server.received_requests().await.unwrap().is_empty());
    }
}
