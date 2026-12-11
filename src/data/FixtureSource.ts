import { USER_SEARCH_MAX, type JiraSource, type SearchResult } from "./JiraSource";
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
import type { MockSite } from "./mockData";
import { combineJql, keysJql } from "./jqlPresets";
import { matchesMockJql, parseMockJql } from "./mockJql";

/** The longest name a user search takes, in code points (as the Rust core's `is_user_query`). */
const MAX_USER_QUERY = 255;

/** Runs `fn` as an async method body would: a throw becomes a rejection, never a synchronous exception. */
export const settle = <T>(fn: () => T): Promise<T> =>
  new Promise((resolve) => {
    resolve(fn());
  });

/** In-memory JiraSource over fixture data. `failSites` simulate a site that is down. */
export class FixtureSource implements JiraSource {
  constructor(
    private readonly sites: Readonly<Partial<Record<string, MockSite>>>,
    private readonly linkTypes: RawLinkType[],
    private readonly failSites: ReadonlySet<string> = new Set(),
  ) {}

  private site(siteId: string): MockSite {
    if (this.failSites.has(siteId)) throw new Error("Simulated outage (503 Service Unavailable)");
    const s = this.sites[siteId];
    if (!s) throw new Error("Could not connect: no mock data for this site");
    return s;
  }

  async countByJql(siteId: string, jql: string): Promise<number> {
    return (await this.fetchByJql(siteId, jql)).issues.length;
  }

  /** No total, as Jira's search gives none. */
  fetchByJql(siteId: string, jql: string, maxResults?: number): Promise<SearchResult> {
    return settle(() => {
      const clauses = parseMockJql(jql);
      const hits = this.site(siteId).issues.filter((i) => matchesMockJql(i, clauses));
      return { issues: maxResults === undefined ? hits : hits.slice(0, maxResults) };
    });
  }

  async fetchByKeys(siteId: string, keys: readonly string[], filter?: string): Promise<RawIssue[]> {
    return (await this.fetchByJql(siteId, keysJql(keys, filter), keys.length)).issues;
  }

  async fetchEpic(siteId: string, key: string, filter?: string): Promise<{ epic: RawIssue; children: RawIssue[] }> {
    const s = this.site(siteId);
    const epic = s.issues.find((i) => i.key === key);
    if (!epic) throw new Error(`Issue ${key} does not exist`);
    if (epic.fields.issuetype?.name !== "Epic") throw new Error(`${key} is not an epic`);
    return { epic, children: (await this.fetchByJql(siteId, combineJql(filter ?? "", `parent = ${key}`))).issues };
  }

  fetchIssue(siteId: string, key: string): Promise<RawIssue> {
    return settle(() => {
      const hit = this.site(siteId).issues.find((i) => i.key === key);
      if (!hit) throw new Error(`Issue ${key} does not exist`);
      return hit;
    });
  }

  async fetchDescription(siteId: string, key: string): Promise<unknown> {
    await this.fetchIssue(siteId, key);
    return this.site(siteId).descriptions?.[key] ?? null;
  }

  fetchRemoteLinks(siteId: string, key: string): Promise<RawRemoteLink[]> {
    return settle(() => this.site(siteId).remoteLinks[key] ?? []);
  }

  fetchStatusHistory(siteId: string, issueIds: readonly string[]): Promise<RawIssueChangeLog[]> {
    return settle(() => {
      const logs = this.site(siteId).changelogs ?? {};
      return issueIds.flatMap((id) => {
        const changeHistories = logs[id];
        return changeHistories ? [{ issueId: id, changeHistories }] : [];
      });
    });
  }

  fetchStatuses(siteId: string): Promise<RawStatusDef[]> {
    return settle(() => this.site(siteId).statuses ?? []);
  }

  /** The issue types the project's fixtures use, each allowed any of the site's statuses (as the Rust mock does). */
  fetchProjectStatuses(siteId: string, project: string): Promise<RawProjectIssueType[]> {
    return settle(() => {
      const site = this.site(siteId);
      const types = new Set(site.issues.filter((i) => i.key.startsWith(`${project}-`)).flatMap((i) => i.fields.issuetype?.name ?? []));
      return [...types].sort().map((name) => ({ name, statuses: site.statuses ?? [] }));
    });
  }

  /** Everyone assigned one of the project's fixture tickets, in any status (as the Rust mock does). */
  fetchAssignableUsers(siteId: string, project: string): Promise<RawUser[]> {
    return settle(() => {
      const found = new Map<string, RawUser>();
      for (const i of this.site(siteId).issues) {
        const u = i.fields.assignee;
        if (i.key.startsWith(`${project}-`) && u?.accountId && !found.has(u.accountId)) found.set(u.accountId, u);
      }
      return [...found.values()].slice(0, USER_SEARCH_MAX);
    });
  }

  /** The fixtures' assignees, reporters and signed-in user whose name or email contains `query`, any case (as the Rust mock does). */
  findUsers(siteId: string, query: string): Promise<RawUser[]> {
    return settle(() => {
      // As the live search: a blank name, or one longer than a display name can be, is no search.
      if (!query.trim() || Array.from(query).length > MAX_USER_QUERY) throw new Error("A user search needs a name");
      const site = this.site(siteId);
      const q = query.toLowerCase();
      const people = [...site.issues.flatMap((i) => [i.fields.assignee, i.fields.reporter]), site.myself];
      const found = new Map<string, RawUser>();
      for (const u of people) {
        if (!u?.accountId || found.has(u.accountId)) continue;
        const email = (u as { emailAddress?: unknown }).emailAddress;
        if ([u.displayName, typeof email === "string" ? email : ""].some((s) => s.toLowerCase().includes(q))) found.set(u.accountId, u);
      }
      return [...found.values()].slice(0, USER_SEARCH_MAX);
    });
  }

  fetchMyself(siteId: string): Promise<RawUser> {
    return settle(() => {
      const me = this.site(siteId).myself;
      if (!me) throw new Error(`No signed-in user in the ${siteId} fixtures`);
      return me;
    });
  }

  fetchPriorities(siteId: string): Promise<RawPriority[]> {
    return settle(() => this.site(siteId).priorities ?? []);
  }

  fetchLinkTypes(siteId: string): Promise<RawLinkType[]> {
    return settle(() => {
      this.site(siteId);
      return this.linkTypes;
    });
  }
}
