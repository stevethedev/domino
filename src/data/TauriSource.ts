import { invoke } from "@tauri-apps/api/core";
import type { JiraSource, SearchResult } from "./JiraSource";
import { keysJql } from "./jqlPresets";
import type {
  RawIssue,
  RawIssueChangeLog,
  RawLinkType,
  RawPriority,
  RawProjectIssueType,
  RawRemoteLink,
  RawStatusDef,
  RawUser,
} from "./jiraTypes";

/** Calls the Rust core, which holds credentials and talks to Jira (or the mock backend). */
export class TauriSource implements JiraSource {
  async fetchByJql(siteId: string, jql: string, maxResults?: number): Promise<SearchResult> {
    return { issues: await invoke<RawIssue[]>("fetch_by_jql", { siteId, jql, maxResults }) };
  }
  countByJql(siteId: string, jql: string): Promise<number> {
    return invoke("count_by_jql", { siteId, jql });
  }
  async fetchByKeys(siteId: string, keys: readonly string[], filter?: string): Promise<RawIssue[]> {
    return (await this.fetchByJql(siteId, keysJql(keys, filter), keys.length)).issues;
  }
  fetchEpic(siteId: string, key: string, filter?: string): Promise<{ epic: RawIssue; children: RawIssue[] }> {
    return invoke("fetch_epic", { siteId, key, filter });
  }
  fetchIssue(siteId: string, key: string): Promise<RawIssue> {
    return invoke("fetch_issue", { siteId, key });
  }
  fetchDescription(siteId: string, key: string): Promise<unknown> {
    return invoke("fetch_description", { siteId, key });
  }
  fetchRemoteLinks(siteId: string, key: string): Promise<RawRemoteLink[]> {
    return invoke("fetch_remote_links", { siteId, key });
  }
  async fetchStatusHistory(siteId: string, issueIds: readonly string[]): Promise<RawIssueChangeLog[]> {
    const res = await invoke<{ issueChangeLogs: RawIssueChangeLog[] }>("fetch_status_history", { siteId, issueIds });
    return res.issueChangeLogs;
  }
  fetchStatuses(siteId: string): Promise<RawStatusDef[]> {
    return invoke("fetch_statuses", { siteId });
  }
  fetchProjectStatuses(siteId: string, project: string): Promise<RawProjectIssueType[]> {
    return invoke("fetch_project_statuses", { siteId, project });
  }
  findUsers(siteId: string, query: string): Promise<RawUser[]> {
    return invoke("find_users", { siteId, query });
  }
  fetchAssignableUsers(siteId: string, project: string): Promise<RawUser[]> {
    return invoke("fetch_assignable_users", { siteId, project });
  }
  fetchMyself(siteId: string): Promise<RawUser> {
    return invoke("fetch_myself", { siteId });
  }
  fetchPriorities(siteId: string): Promise<RawPriority[]> {
    return invoke("fetch_priorities", { siteId });
  }
  async fetchLinkTypes(siteId: string): Promise<RawLinkType[]> {
    const res = await invoke<{ issueLinkTypes: RawLinkType[] }>("fetch_link_types", { siteId });
    return res.issueLinkTypes;
  }
}
