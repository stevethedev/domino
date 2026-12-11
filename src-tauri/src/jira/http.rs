//! Phase 2 backend: Jira Cloud REST API v3.
//!
//! - API token: Basic auth against the site's own base URL.
//! - OAuth 3LO: Bearer token against `https://api.atlassian.com/ex/jira/{cloudId}`; the cloudId is
//!   discovered via accessible-resources on first use and saved back into the config.
//! - Search pages through `POST /rest/api/3/search/jql` with `nextPageToken`, asking only for the
//!   fields Domino renders. 429/503 are retried honoring Retry-After.
//! - Error messages never include credentials or request headers.

use super::oauth::{cloud_id_for, truncate, OAuth};
use super::{and_filter, is_issue_id, is_issue_key, JiraBackend, JiraResult};
use crate::config::{ConfigHandle, SiteAuth, SiteConfig};
use crate::secrets::SecretStore;
use async_trait::async_trait;
use base64::Engine;
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// `customfield_10014` is the legacy "Epic Link" field, a fallback for epics on older company-managed projects.
pub(crate) const FIELDS: &[&str] = &[
    "summary",
    "issuetype",
    "status",
    "priority",
    "assignee",
    "reporter",
    "customfield_10016",
    "customfield_10014",
    "parent",
    "issuelinks",
    "resolutiondate",
    "duedate",
    "created",
    "fixVersions",
];
/// `changelog/bulkfetch` accepts up to 1000 issues per request.
const CHANGELOG_BATCH: usize = 1000;
const PAGE_SIZE: usize = 100;
const MAX_PRIORITY_PAGES: usize = 10;
const MAX_RETRIES: u32 = 3;
const MAX_RETRY_WAIT: Duration = Duration::from_secs(30);

pub(crate) struct HttpBackend {
    http: reqwest::Client,
    secrets: Arc<dyn SecretStore>,
    oauth: Arc<OAuth>,
    config: Arc<ConfigHandle>,
    /// Base for retry backoff; shortened in tests.
    backoff: Duration,
    /// Per site, a hash of the credential Jira said may browse users, and when: an empty user search
    /// with it needs no second ask for `grant_ttl`, as Jira can revoke the permission under the same
    /// token. Only a yes is kept, so a refused account keeps getting told why.
    browses_users: Mutex<HashMap<String, (u64, Instant)>>,
    /// How long a "may browse users" answer holds: long enough for one count's lookups.
    grant_ttl: Duration,
}

struct Target {
    base: String,
    auth: String, // full Authorization header value
}

/// The shared HTTPS client. Fails only if the TLS backend can't be set up.
pub(crate) fn http_client() -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent(concat!("Domino/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(60))
        .https_only(true)
        .build()
}

impl HttpBackend {
    pub(crate) fn new(http: reqwest::Client, secrets: Arc<dyn SecretStore>, oauth: Arc<OAuth>, config: Arc<ConfigHandle>) -> Self {
        Self {
            http,
            secrets,
            oauth,
            config,
            backoff: Duration::from_secs(1),
            browses_users: Mutex::default(),
            grant_ttl: Duration::from_secs(60),
        }
    }

    #[cfg(test)]
    const fn with_backoff(mut self, d: Duration) -> Self {
        self.backoff = d;
        self
    }

    #[cfg(test)]
    const fn with_grant_ttl(mut self, d: Duration) -> Self {
        self.grant_ttl = d;
        self
    }

    async fn target(&self, site: &SiteConfig) -> JiraResult<Target> {
        match &site.auth {
            SiteAuth::ApiToken { email, secret_ref } => {
                let token = self.secrets.get(secret_ref)?;
                let basic = base64::engine::general_purpose::STANDARD.encode(format!("{email}:{token}"));
                Ok(Target { base: site.base_url.trim_end_matches('/').into(), auth: format!("Basic {basic}") })
            }
            SiteAuth::GitHubToken { .. } => Err(format!("{} is a GitHub site, not a Jira site", site.label)),
            SiteAuth::OAuth3lo => {
                let token = self.oauth.access_token().await?;
                let cloud_id = match self.config.site(&site.id).and_then(|s| s.cloud_id).or_else(|| site.cloud_id.clone()) {
                    Some(id) => id,
                    None => self.discover_cloud_id(site).await?,
                };
                Ok(Target { base: format!("{}/ex/jira/{cloud_id}", self.oauth.api_base()), auth: format!("Bearer {token}") })
            }
        }
    }

    /// Whether the site's account may browse users, asked once per credential and `grant_ttl` (a new
    /// token asks again).
    async fn check_browses_users(&self, site: &SiteConfig) -> JiraResult<()> {
        let target = self.target(site).await?;
        let mut hasher = DefaultHasher::new();
        (&target.base, &target.auth).hash(&mut hasher);
        let credential = hasher.finish();
        let fresh = |&(granted, at): &(u64, Instant)| granted == credential && at.elapsed() < self.grant_ttl;
        if self.browses_users().get(&site.id).is_some_and(fresh) {
            return Ok(());
        }
        let perms = self.send(site, Method::GET, "/rest/api/3/mypermissions?permissions=USER_PICKER", None).await?;
        if perms.pointer("/permissions/USER_PICKER/havePermission").and_then(Value::as_bool) != Some(true) {
            return Err(format!("{} can't list users: the account needs Jira's \"Browse users and groups\" permission", site.label));
        }
        self.browses_users().insert(site.id.clone(), (credential, Instant::now()));
        Ok(())
    }

    /// Only a cache: a panic while it was held leaves nothing to undo.
    fn browses_users(&self) -> MutexGuard<'_, HashMap<String, (u64, Instant)>> {
        self.browses_users.lock().unwrap_or_else(PoisonError::into_inner)
    }

    async fn discover_cloud_id(&self, site: &SiteConfig) -> JiraResult<String> {
        let resources = self.oauth.accessible_resources().await?;
        let id = cloud_id_for(&site.base_url, &resources)
            .ok_or_else(|| format!("Your Atlassian account has no access to {} (or the OAuth app lacks Jira scopes)", site.base_url))?;
        self.config.set_cloud_id(&site.base_url, &id)?;
        log::info!("discovered cloudId for {}", site.id);
        Ok(id)
    }

    async fn send(&self, site: &SiteConfig, method: Method, path: &str, body: Option<&Value>) -> JiraResult<Value> {
        let target = self.target(site).await?;
        let url = format!("{}{path}", target.base);
        let mut attempt = 0;
        loop {
            let mut req = self
                .http
                .request(method.clone(), &url)
                .header(reqwest::header::AUTHORIZATION, &target.auth)
                .header(reqwest::header::ACCEPT, "application/json");
            if let Some(b) = body {
                req = req.json(b);
            }
            let res = req.send().await.map_err(|e| {
                if e.is_timeout() {
                    format!("{} timed out", site.label)
                } else {
                    format!("Could not reach {}: {}", site.base_url, e.without_url())
                }
            })?;
            let status = res.status();
            if status.is_success() {
                return if status == StatusCode::NO_CONTENT {
                    Ok(Value::Null)
                } else {
                    res.json().await.map_err(|e| {
                        log::warn!("{}: unreadable response: {e}", site.id);
                        format!("{} returned a response Domino couldn't read", site.label)
                    })
                };
            }
            if (status == StatusCode::TOO_MANY_REQUESTS || status == StatusCode::SERVICE_UNAVAILABLE) && attempt < MAX_RETRIES {
                let wait = res
                    .headers()
                    .get(reqwest::header::RETRY_AFTER)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.trim().parse::<u64>().ok())
                    .map_or_else(|| self.backoff * 2_u32.pow(attempt), Duration::from_secs)
                    .min(MAX_RETRY_WAIT);
                attempt += 1;
                log::warn!("{} rate limited ({}), retry {attempt} in {wait:?}", site.id, status.as_u16());
                tokio::time::sleep(wait).await;
                continue;
            }
            let detail: Value = res.json().await.unwrap_or(Value::Null);
            return Err(describe_error(site, status, &detail));
        }
    }

    async fn search_all(&self, site: &SiteConfig, jql: &str, max: Option<usize>) -> JiraResult<Vec<Value>> {
        let limit = max.unwrap_or(usize::MAX);
        let mut out = Vec::new();
        let mut next: Option<String> = None;
        loop {
            let want = PAGE_SIZE.min(limit - out.len());
            let body = with_page_token(json!({ "jql": jql, "fields": FIELDS, "maxResults": want }), next.as_deref());
            let page = self.send(site, Method::POST, "/rest/api/3/search/jql", Some(&body)).await?;
            let issues = page.get("issues").and_then(Value::as_array).cloned().unwrap_or_default();
            let empty = issues.is_empty();
            out.extend(issues);
            let prev = next.take();
            next = page.get("nextPageToken").and_then(Value::as_str).map(String::from);
            let last = page.get("isLast").and_then(Value::as_bool).unwrap_or_else(|| next.is_none());
            // An empty page or a repeated token would otherwise page forever.
            if last || empty || next.is_none() || next == prev || out.len() >= limit {
                break;
            }
        }
        out.truncate(limit);
        Ok(out)
    }
}

/// `body` with Jira's `nextPageToken` added when there is one (the first page has none).
fn with_page_token(mut body: Value, token: Option<&str>) -> Value {
    if let (Some(token), Some(fields)) = (token, body.as_object_mut()) {
        fields.insert("nextPageToken".to_owned(), json!(token));
    }
    body
}

fn describe_error(site: &SiteConfig, status: StatusCode, detail: &Value) -> String {
    let mut msgs: Vec<String> =
        detail.get("errorMessages").and_then(Value::as_array).into_iter().flatten().filter_map(|m| m.as_str().map(String::from)).collect();
    if let Some(errs) = detail.get("errors").and_then(Value::as_object) {
        msgs.extend(errs.iter().filter_map(|(k, v)| v.as_str().map(|v| format!("{k}: {v}"))));
    }
    let jira = if msgs.is_empty() { String::new() } else { format!(": {}", truncate(&msgs.join("; "), 300)) };
    let hint = match status {
        StatusCode::UNAUTHORIZED => match site.auth {
            SiteAuth::ApiToken { .. } => " (check the email and API token)",
            SiteAuth::OAuth3lo => " (reconnect with Atlassian in Settings)",
            SiteAuth::GitHubToken { .. } => "",
        },
        StatusCode::FORBIDDEN => " (your account lacks permission)",
        StatusCode::TOO_MANY_REQUESTS => " (rate limited; try again shortly)",
        _ => "",
    };
    format!("{} returned {}{hint}{jira}", site.label, status.as_u16())
}

/// Pages can split one issue's history; join entries for the same issue id.
fn merge_changelogs(logs: Vec<Value>) -> Vec<Value> {
    let mut order: Vec<String> = Vec::new();
    let mut by_id: HashMap<String, Vec<Value>> = HashMap::new();
    for log in logs {
        let id = match log.get("issueId") {
            Some(Value::String(s)) => s.clone(),
            other => other.unwrap_or(&Value::Null).to_string(),
        };
        let histories = log.get("changeHistories").and_then(Value::as_array).cloned().unwrap_or_default();
        if !by_id.contains_key(&id) {
            order.push(id.clone());
        }
        by_id.entry(id).or_default().extend(histories);
    }
    order.into_iter().map(|id| json!({ "issueId": id, "changeHistories": by_id.remove(&id).unwrap_or_default() })).collect()
}

fn check_key(key: &str) -> JiraResult<()> {
    if is_issue_key(key) {
        Ok(())
    } else {
        Err(format!("\"{key}\" is not a valid issue key"))
    }
}

#[async_trait]
impl JiraBackend for HttpBackend {
    async fn search(&self, site: &SiteConfig, jql: &str, max_results: Option<usize>) -> JiraResult<Vec<Value>> {
        self.search_all(site, jql, max_results).await
    }

    async fn count(&self, site: &SiteConfig, jql: &str) -> JiraResult<u64> {
        // ORDER BY means nothing to a count, and Jira may refuse it there.
        let body = json!({ "jql": crate::jira::strip_order_by(jql) });
        let v = self.send(site, Method::POST, "/rest/api/3/search/approximate-count", Some(&body)).await?;
        v.get("count").and_then(Value::as_u64).ok_or_else(|| format!("{} didn't say how many tickets match", site.label))
    }

    async fn epic(&self, site: &SiteConfig, key: &str, filter: Option<&str>) -> JiraResult<Value> {
        let epic = self.issue(site, key).await?;
        // `parent` covers team-managed and (since 2024) company-managed epics on Jira Cloud.
        let children = self.search_all(site, &and_filter(&format!("parent = {key}"), filter), None).await?;
        Ok(json!({ "epic": epic, "children": children }))
    }

    async fn issue(&self, site: &SiteConfig, key: &str) -> JiraResult<Value> {
        check_key(key)?;
        self.send(site, Method::GET, &format!("/rest/api/3/issue/{key}?fields={}", FIELDS.join(",")), None).await
    }

    async fn description(&self, site: &SiteConfig, key: &str) -> JiraResult<Value> {
        check_key(key)?;
        let v = self.send(site, Method::GET, &format!("/rest/api/3/issue/{key}?fields=description"), None).await?;
        Ok(v.pointer("/fields/description").cloned().unwrap_or(Value::Null))
    }

    async fn remote_links(&self, site: &SiteConfig, key: &str) -> JiraResult<Vec<Value>> {
        check_key(key)?;
        let v = self.send(site, Method::GET, &format!("/rest/api/3/issue/{key}/remotelink"), None).await?;
        Ok(v.as_array().cloned().unwrap_or_default())
    }

    async fn link_types(&self, site: &SiteConfig) -> JiraResult<Value> {
        self.send(site, Method::GET, "/rest/api/3/issueLinkType", None).await
    }

    async fn myself(&self, site: &SiteConfig) -> JiraResult<Value> {
        self.send(site, Method::GET, "/rest/api/3/myself", None).await
    }

    async fn status_history(&self, site: &SiteConfig, issue_ids: &[String]) -> JiraResult<Value> {
        if let Some(bad) = issue_ids.iter().find(|id| !is_issue_id(id)) {
            return Err(format!("\"{bad}\" is not a valid issue id"));
        }
        let mut logs = Vec::new();
        for batch in issue_ids.chunks(CHANGELOG_BATCH) {
            let mut next: Option<String> = None;
            loop {
                let body = with_page_token(
                    json!({ "issueIdsOrKeys": batch, "fieldIds": ["status"], "maxResults": CHANGELOG_BATCH }),
                    next.as_deref(),
                );
                let page = self.send(site, Method::POST, "/rest/api/3/changelog/bulkfetch", Some(&body)).await?;
                let items = page.get("issueChangeLogs").and_then(Value::as_array).cloned().unwrap_or_default();
                let empty = items.is_empty();
                logs.extend(items);
                let prev = next.take();
                next = page.get("nextPageToken").and_then(Value::as_str).map(String::from);
                if empty || next.is_none() || next == prev {
                    break;
                }
            }
        }
        Ok(json!({ "issueChangeLogs": merge_changelogs(logs) }))
    }

    async fn statuses(&self, site: &SiteConfig) -> JiraResult<Value> {
        self.send(site, Method::GET, "/rest/api/3/status", None).await
    }

    async fn project_statuses(&self, site: &SiteConfig, project: &str) -> JiraResult<Value> {
        if !crate::jira::is_project_key(project) {
            return Err(format!("\"{project}\" is not a valid project key"));
        }
        self.send(site, Method::GET, &format!("/rest/api/3/project/{project}/statuses"), None).await
    }

    async fn find_users(&self, site: &SiteConfig, query: &str) -> JiraResult<Vec<Value>> {
        if !crate::jira::is_user_query(query) {
            return Err("A user search needs a name".into());
        }
        let q: String = url::form_urlencoded::byte_serialize(query.as_bytes()).collect();
        let path = format!("/rest/api/3/user/search?query={q}&maxResults={}", crate::jira::USER_SEARCH_MAX);
        let v = self.send(site, Method::GET, &path, None).await?;
        let users = v.as_array().cloned().unwrap_or_default();
        // Jira answers with nobody, not an error, when the account may not browse users: tell the two apart.
        if users.is_empty() {
            self.check_browses_users(site).await?;
        }
        Ok(users)
    }

    async fn assignable_users(&self, site: &SiteConfig, project: &str) -> JiraResult<Vec<Value>> {
        if !crate::jira::is_project_key(project) {
            return Err(format!("\"{project}\" is not a valid project key"));
        }
        let path = format!("/rest/api/3/user/assignable/search?project={project}&maxResults={}", crate::jira::USER_SEARCH_MAX);
        let v = self.send(site, Method::GET, &path, None).await?;
        Ok(v.as_array().cloned().unwrap_or_default())
    }

    async fn priorities(&self, site: &SiteConfig) -> JiraResult<Vec<Value>> {
        let mut all = Vec::new();
        // A site has a handful of priorities; the page cap only guards against a server that never says isLast.
        for _ in 0..MAX_PRIORITY_PAGES {
            let path = format!("/rest/api/3/priority/search?startAt={}&maxResults={PAGE_SIZE}", all.len());
            let page = self.send(site, Method::GET, &path, None).await?;
            let values = page.get("values").and_then(Value::as_array).cloned().unwrap_or_default();
            let done = values.is_empty() || page.get("isLast").and_then(Value::as_bool).unwrap_or(true);
            all.extend(values);
            if done {
                break;
            }
        }
        Ok(all)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{ConfigFile, DominoConfig, SEED_CONFIG};
    use crate::jira::oauth::{CLIENT_ID_REF, CLIENT_SECRET_REF, REFRESH_TOKEN_REF};
    use crate::secrets::MemorySecrets;
    use wiremock::matchers::{body_partial_json, header, method, path, query_param};
    use wiremock::{Mock, MockServer, Request, Respond, ResponseTemplate};

    struct Fixture {
        server: MockServer,
        backend: HttpBackend,
        config: Arc<ConfigHandle>,
        _dir: tempfile::TempDir,
    }

    async fn fixture() -> Fixture {
        let server = MockServer::start().await;
        let dir = tempfile::tempdir().unwrap();
        // Seed a config whose sites point at the mock server (validation requires https, so write it directly).
        let mut cfg: DominoConfig = serde_json::from_str(SEED_CONFIG).unwrap();
        cfg.sites[0].base_url = server.uri();
        let file = ConfigFile::new(dir.path());
        file.save(&cfg).unwrap();
        let config = Arc::new(ConfigHandle::load_unvalidated(file).unwrap());
        let secrets: Arc<dyn SecretStore> = Arc::new(MemorySecrets::default());
        secrets.set("DOMINO_ACME_TOKEN", "tok-123").unwrap();
        secrets.set(CLIENT_ID_REF, "cid").unwrap();
        secrets.set(CLIENT_SECRET_REF, "csecret").unwrap();
        secrets.set(REFRESH_TOKEN_REF, "rt").unwrap();
        let http = reqwest::Client::new();
        let oauth = Arc::new(OAuth::with_endpoints(http.clone(), Arc::clone(&secrets), &server.uri(), &server.uri()));
        let backend = HttpBackend::new(http, secrets, oauth, Arc::clone(&config)).with_backoff(Duration::from_millis(1));
        Fixture { server, backend, config, _dir: dir }
    }

    fn acme(f: &Fixture) -> SiteConfig {
        f.config.site("acme").unwrap()
    }

    fn issue(key: &str) -> Value {
        json!({ "id": key, "key": key, "fields": { "summary": key } })
    }

    #[tokio::test]
    async fn counts_without_fetching_and_without_order_by() {
        let f = fixture().await;
        Mock::given(method("POST"))
            .and(path("/rest/api/3/search/approximate-count"))
            .and(body_partial_json(json!({ "jql": "project = CORE" })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "count": 1240 })))
            .mount(&f.server)
            .await;
        assert_eq!(f.backend.count(&acme(&f), "project = CORE ORDER BY rank").await.unwrap(), 1240);
    }

    #[tokio::test]
    async fn api_token_search_pages_with_next_page_token() {
        let f = fixture().await;
        // "acme@example:tok-123"-style Basic header built from the config email + keychain token.
        let basic = format!("Basic {}", base64::engine::general_purpose::STANDARD.encode("bot@acme.example:tok-123"));
        Mock::given(method("POST"))
            .and(path("/rest/api/3/search/jql"))
            .and(header("authorization", basic.as_str()))
            .and(body_partial_json(json!({ "jql": "project = CORE", "nextPageToken": "p2" })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "issues": [issue("CORE-3")], "isLast": true })))
            .mount(&f.server)
            .await;
        Mock::given(method("POST"))
            .and(path("/rest/api/3/search/jql"))
            .and(header("authorization", basic.as_str()))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "issues": [issue("CORE-1"), issue("CORE-2")], "nextPageToken": "p2", "isLast": false
            })))
            .mount(&f.server)
            .await;
        let got = f.backend.search(&acme(&f), "project = CORE", None).await.unwrap();
        let keys: Vec<_> = got.iter().map(|i| i["key"].as_str().unwrap().to_owned()).collect();
        assert_eq!(keys, ["CORE-1", "CORE-2", "CORE-3"]);

        let reqs = f.server.received_requests().await.unwrap();
        let first: Value = serde_json::from_slice(&reqs[0].body).unwrap();
        assert_eq!(first["fields"], json!(FIELDS));
        assert!(first.get("nextPageToken").is_none());
    }

    #[tokio::test]
    async fn search_stops_at_max_results() {
        let f = fixture().await;
        Mock::given(method("POST"))
            .and(path("/rest/api/3/search/jql"))
            .and(body_partial_json(json!({ "maxResults": 2 })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "issues": [issue("A-1"), issue("A-2")], "nextPageToken": "more", "isLast": false
            })))
            .expect(1)
            .mount(&f.server)
            .await;
        assert_eq!(f.backend.search(&acme(&f), "project = A", Some(2)).await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn search_stops_on_empty_page_even_with_a_token() {
        let f = fixture().await;
        Mock::given(method("POST"))
            .and(path("/rest/api/3/search/jql"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "issues": [], "nextPageToken": "same", "isLast": false })))
            .expect(1)
            .mount(&f.server)
            .await;
        assert_eq!(f.backend.search(&acme(&f), "project = A", None).await.unwrap(), Vec::<Value>::new());
    }

    struct RateLimitOnce(std::sync::atomic::AtomicBool);
    impl Respond for RateLimitOnce {
        fn respond(&self, _: &Request) -> ResponseTemplate {
            if self.0.swap(false, std::sync::atomic::Ordering::SeqCst) {
                ResponseTemplate::new(429).insert_header("Retry-After", "0")
            } else {
                ResponseTemplate::new(200)
                    .set_body_json(json!([{ "id": 1, "relationship": "blocks", "object": { "url": "https://x/browse/A-1" } }]))
            }
        }
    }

    #[tokio::test]
    async fn retries_after_429() {
        let f = fixture().await;
        Mock::given(method("GET"))
            .and(path("/rest/api/3/issue/CORE-1/remotelink"))
            .respond_with(RateLimitOnce(true.into()))
            .expect(2)
            .mount(&f.server)
            .await;
        assert_eq!(f.backend.remote_links(&acme(&f), "CORE-1").await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn errors_are_descriptive_and_never_contain_the_token() {
        let f = fixture().await;
        Mock::given(method("GET"))
            .and(path("/rest/api/3/myself"))
            .respond_with(ResponseTemplate::new(401).set_body_json(json!({ "errorMessages": ["Client must be authenticated"] })))
            .mount(&f.server)
            .await;
        let err = f.backend.health(&acme(&f)).await.unwrap_err();
        assert!(err.contains("401") && err.contains("API token") && err.contains("Client must be authenticated"), "{err}");
        assert!(!err.contains("tok-123"));
    }

    #[tokio::test]
    async fn rejects_invalid_keys_before_any_request() {
        let f = fixture().await;
        f.backend.issue(&acme(&f), "../admin").await.unwrap_err();
        f.backend.remote_links(&acme(&f), "A-1/../../x").await.unwrap_err();
        assert!(f.server.received_requests().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn issue_requests_only_needed_fields() {
        let f = fixture().await;
        Mock::given(method("GET"))
            .and(path("/rest/api/3/issue/CORE-7"))
            .and(query_param("fields", FIELDS.join(",").as_str()))
            .respond_with(ResponseTemplate::new(200).set_body_json(issue("CORE-7")))
            .mount(&f.server)
            .await;
        assert_eq!(f.backend.issue(&acme(&f), "CORE-7").await.unwrap()["key"], "CORE-7");
    }

    #[tokio::test]
    async fn description_requests_only_the_description() {
        let f = fixture().await;
        let doc = json!({ "type": "doc", "version": 1, "content": [] });
        Mock::given(method("GET"))
            .and(path("/rest/api/3/issue/CORE-7"))
            .and(query_param("fields", "description"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "key": "CORE-7", "fields": { "description": doc } })))
            .mount(&f.server)
            .await;
        Mock::given(method("GET"))
            .and(path("/rest/api/3/issue/CORE-8"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "key": "CORE-8", "fields": { "description": null } })))
            .mount(&f.server)
            .await;
        assert_eq!(f.backend.description(&acme(&f), "CORE-7").await.unwrap(), doc);
        assert_eq!(f.backend.description(&acme(&f), "CORE-8").await.unwrap(), Value::Null);
        assert!(f.backend.description(&acme(&f), "CORE-7?x=1").await.is_err(), "keys are validated");
    }

    #[tokio::test]
    async fn oauth_site_discovers_and_persists_cloud_id_then_uses_gateway() {
        let f = fixture().await;
        Mock::given(method("POST"))
            .and(path("/oauth/token"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({ "access_token": "at", "expires_in": 3600, "refresh_token": "rt2" })),
            )
            .mount(&f.server)
            .await;
        Mock::given(method("GET"))
            .and(path("/oauth/token/accessible-resources"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!([{ "id": "cloud-9", "url": "https://partner.atlassian.net", "name": "p" }])),
            )
            .expect(1)
            .mount(&f.server)
            .await;
        Mock::given(method("GET"))
            .and(path("/ex/jira/cloud-9/rest/api/3/myself"))
            .and(header("authorization", "Bearer at"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "accountId": "me" })))
            .expect(2)
            .mount(&f.server)
            .await;
        let partner = f.config.site("partner").unwrap();
        f.backend.health(&partner).await.unwrap();
        assert_eq!(f.config.site("partner").unwrap().cloud_id.as_deref(), Some("cloud-9"));
        f.backend.health(&partner).await.unwrap(); // second call: cached cloudId, no discovery
    }

    #[tokio::test]
    async fn status_history_pages_merges_and_validates_ids() {
        let f = fixture().await;
        let entry = |id: &str, h: &str| json!({ "issueId": id, "changeHistories": [{ "id": h, "created": "2026-09-01T10:00:00.000+0000", "items": [] }] });
        Mock::given(method("POST"))
            .and(path("/rest/api/3/changelog/bulkfetch"))
            .and(body_partial_json(json!({ "nextPageToken": "p2" })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "issueChangeLogs": [entry("2", "c"), entry("1", "b")] })))
            .mount(&f.server)
            .await;
        Mock::given(method("POST"))
            .and(path("/rest/api/3/changelog/bulkfetch"))
            .and(body_partial_json(json!({ "issueIdsOrKeys": ["1", "2"], "fieldIds": ["status"] })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "issueChangeLogs": [entry("1", "a")], "nextPageToken": "p2" })))
            .mount(&f.server)
            .await;
        let v = f.backend.status_history(&acme(&f), &["1".into(), "2".into()]).await.unwrap();
        let logs = v["issueChangeLogs"].as_array().unwrap();
        assert_eq!(logs.len(), 2, "issue 1's history split across pages is merged");
        assert_eq!(logs[0]["issueId"], "1");
        assert_eq!(logs[0]["changeHistories"].as_array().unwrap().len(), 2);

        f.backend.status_history(&acme(&f), &["1; DROP".into()]).await.unwrap_err();
    }

    #[tokio::test]
    async fn project_statuses_ask_for_a_valid_project_only() {
        let f = fixture().await;
        let types = json!([{ "name": "Bug", "statuses": [{ "id": "1", "name": "Open" }] }]);
        Mock::given(method("GET"))
            .and(path("/rest/api/3/project/CORE/statuses"))
            .respond_with(ResponseTemplate::new(200).set_body_json(types.clone()))
            .mount(&f.server)
            .await;
        assert_eq!(f.backend.project_statuses(&acme(&f), "CORE").await.unwrap(), types);
        f.backend.project_statuses(&acme(&f), "../myself").await.unwrap_err();
    }

    #[tokio::test]
    async fn find_users_searches_by_name_and_refuses_a_blank_one() {
        let f = fixture().await;
        let users = json!([{ "accountId": "a1", "displayName": "Ada & Co" }]);
        Mock::given(method("GET"))
            .and(path("/rest/api/3/user/search"))
            .and(query_param("query", "Ada & Co"))
            .and(query_param("maxResults", "100"))
            .respond_with(ResponseTemplate::new(200).set_body_json(users.clone()))
            .mount(&f.server)
            .await;
        assert_eq!(Value::Array(f.backend.find_users(&acme(&f), "Ada & Co").await.unwrap()), users);
        f.backend.find_users(&acme(&f), "  ").await.unwrap_err();
    }

    #[tokio::test]
    async fn assignable_users_ask_for_a_valid_project_only() {
        let f = fixture().await;
        let users = json!([{ "accountId": "a1", "displayName": "Ada" }]);
        Mock::given(method("GET"))
            .and(path("/rest/api/3/user/assignable/search"))
            .and(query_param("project", "CORE"))
            .and(query_param("maxResults", "100"))
            .respond_with(ResponseTemplate::new(200).set_body_json(users.clone()))
            .mount(&f.server)
            .await;
        assert_eq!(Value::Array(f.backend.assignable_users(&acme(&f), "CORE").await.unwrap()), users);
        f.backend.assignable_users(&acme(&f), "CORE&x=1").await.unwrap_err();
    }

    #[tokio::test]
    async fn find_users_says_it_cant_when_an_empty_answer_is_for_want_of_permission() {
        let f = fixture().await;
        Mock::given(method("GET"))
            .and(path("/rest/api/3/user/search"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([])))
            .mount(&f.server)
            .await;
        let permission = |have: bool| json!({ "permissions": { "USER_PICKER": { "havePermission": have } } });
        let guard = Mock::given(method("GET"))
            .and(path("/rest/api/3/mypermissions"))
            .and(query_param("permissions", "USER_PICKER"))
            .respond_with(ResponseTemplate::new(200).set_body_json(permission(false)))
            .mount_as_scoped(&f.server)
            .await;
        let err = f.backend.find_users(&acme(&f), "Ada").await.unwrap_err();
        assert!(err.contains("Browse users and groups"), "{err}");
        drop(guard);
        Mock::given(method("GET"))
            .and(path("/rest/api/3/mypermissions"))
            .respond_with(ResponseTemplate::new(200).set_body_json(permission(true)))
            .mount(&f.server)
            .await;
        assert!(f.backend.find_users(&acme(&f), "Ada").await.unwrap().is_empty(), "with the permission, nobody has the name");
    }

    #[tokio::test]
    async fn find_users_checks_a_granted_permission_once_per_credential() {
        let f = fixture().await;
        Mock::given(method("GET"))
            .and(path("/rest/api/3/user/search"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([])))
            .mount(&f.server)
            .await;
        Mock::given(method("GET"))
            .and(path("/rest/api/3/mypermissions"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "permissions": { "USER_PICKER": { "havePermission": true } } })))
            // Once for the first token, however many names it misses; once more for a new one.
            .expect(2)
            .mount(&f.server)
            .await;
        for name in ["Ada", "Bo", "Cy"] {
            assert!(f.backend.find_users(&acme(&f), name).await.unwrap().is_empty());
        }
        f.backend.secrets.set("DOMINO_ACME_TOKEN", "tok-456").unwrap();
        assert!(f.backend.find_users(&acme(&f), "Ada").await.unwrap().is_empty());
        f.server.verify().await;
    }

    #[tokio::test]
    async fn find_users_asks_again_once_a_grant_is_old_as_jira_can_revoke_it() {
        let f = fixture().await;
        let site = acme(&f);
        // Every grant already old: no waiting on a clock. That a fresh one holds, the test above shows.
        let backend = f.backend.with_grant_ttl(Duration::ZERO);
        Mock::given(method("GET"))
            .and(path("/rest/api/3/user/search"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([])))
            .mount(&f.server)
            .await;
        let permission = |have: bool| json!({ "permissions": { "USER_PICKER": { "havePermission": have } } });
        let granted = Mock::given(method("GET"))
            .and(path("/rest/api/3/mypermissions"))
            .respond_with(ResponseTemplate::new(200).set_body_json(permission(true)))
            .mount_as_scoped(&f.server)
            .await;
        assert!(backend.find_users(&site, "Ada").await.unwrap().is_empty());
        drop(granted);
        // Revoked, with the same token.
        Mock::given(method("GET"))
            .and(path("/rest/api/3/mypermissions"))
            .respond_with(ResponseTemplate::new(200).set_body_json(permission(false)))
            .mount(&f.server)
            .await;
        let err = backend.find_users(&site, "Bo").await.unwrap_err();
        assert!(err.contains("Browse users and groups"), "{err}");
    }

    #[tokio::test]
    async fn priorities_page_in_the_sites_order() {
        let f = fixture().await;
        let p = |id: &str, name: &str| json!({ "id": id, "name": name });
        Mock::given(method("GET"))
            .and(path("/rest/api/3/priority/search"))
            .and(query_param("startAt", "2"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "values": [p("3", "Low")], "isLast": true })))
            .mount(&f.server)
            .await;
        Mock::given(method("GET"))
            .and(path("/rest/api/3/priority/search"))
            .and(query_param("startAt", "0"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({ "values": [p("1", "High"), p("2", "Medium")], "isLast": false })),
            )
            .mount(&f.server)
            .await;
        let got = f.backend.priorities(&acme(&f)).await.unwrap();
        let names: Vec<_> = got.iter().map(|v| v["name"].as_str().unwrap().to_owned()).collect();
        assert_eq!(names, ["High", "Medium", "Low"]);
    }

    #[tokio::test]
    async fn epic_uses_parent_jql() {
        let f = fixture().await;
        Mock::given(method("GET"))
            .and(path("/rest/api/3/issue/CORE-1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(issue("CORE-1")))
            .mount(&f.server)
            .await;
        Mock::given(method("POST"))
            .and(path("/rest/api/3/search/jql"))
            .and(body_partial_json(json!({ "jql": "parent = CORE-1 AND (project = CORE)" })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "issues": [issue("CORE-10")], "isLast": true })))
            .mount(&f.server)
            .await;
        let v = f.backend.epic(&acme(&f), "CORE-1", Some("project = CORE")).await.unwrap();
        assert_eq!(v["children"][0]["key"], "CORE-10");
    }
}
