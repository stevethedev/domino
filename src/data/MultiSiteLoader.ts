import pLimit, { type LimitFunction } from "p-limit";
import { siteKindOf, type SiteConfig } from "../config/types";
import { issueNode } from "../graph/buildGraph";
import { DEFAULT_LINK_TYPES } from "../graph/linkTypes";
import { matchRemoteUrl } from "../graph/remoteUrl";
import { uidOf } from "../graph/types";
import { hasIssueFilters, passesIssueFilters, type IssueFilters } from "../graph/visible";
import { getOrThrow } from "../lib/guards";
import { errorMessage } from "./errors";
import { combineGitHubQuery } from "./github/query";
import { combineJql } from "./jqlPresets";
import { narrowGitHub, narrowJql, type AssigneeAccounts, type JiraNames } from "./narrowQuery";
import type { JiraSource, SearchResult } from "./JiraSource";
import type { RawIssue, RawLinkType, RawPriority, RawRemoteLink, RawSiteData, RawStatusDef } from "./jiraTypes";
import { coverageOf, linkedSite, siblingsOf, siteForKey } from "./siteScope";
import { exampleKey, isTicketKey } from "./ticketKey";

export type Scope =
  // Per site: (site.baseJql) AND (jql) on Jira sites; site.baseJql plus `github` (a GitHub search) on GitHub sites.
  // `narrow`: of what that finds, only the tickets these issue filters show are loaded (see LoadRun.jql).
  // `narrowAccounts`: per site, the Jira account ids behind the assignee names `narrow` hides, so the
  // search can leave them out too (see narrowJql); derived, so it isn't part of the scope's identity.
  | { mode: "jql"; jql: string; github?: string; narrow?: IssueFilters; narrowAccounts?: Readonly<Record<string, AssigneeAccounts>> }
  | { mode: "epic"; siteId: string; key: string }
  | { mode: "seed"; siteId: string; key: string; depth: number };

/** A site that failed to load, or (`incomplete`) loaded fine but not everything its search matched. */
export type SiteError = { siteId: string; message: string; incomplete?: true };

/**
 * How far over the cap a scope is. `matches`: the query's tickets, counted by searching every site up to
 * `maxOverview` each (`more` when a site had more than that). `nodes`: the scope's tickets fit, but with
 * the tickets they link to it went over, and loading stopped there (so there may be more). `short`: a
 * site's search returned fewer tickets than its exact total (GitHub's stops at 1,000), so the count
 * holds but what was found can't be narrowed.
 */
export type OverCapCount = Readonly<{
  counted: "matches" | "nodes";
  count: number;
  /** The count is short of the query's: a site had more, or went uncounted. */
  more: boolean;
  /** A site's search failed, so went uncounted: it may have matched none, so the count is at least, not more than. */
  uncounted?: true;
  short?: true;
  /** The issue filters the sites' searches left out what they could of: what the overview lacks. */
  searchedWith?: IssueFilters;
  /** With `more`: about how many tickets the query matches, as the sites estimate it (when they could). */
  about?: number;
}>;

export type LoadResult =
  | { kind: "ok"; data: RawSiteData[]; errors: SiteError[] }
  | ({
      kind: "overCap";
      errors: SiteError[];
      /**
       * In query mode: every ticket the search found (before Domino drops what `narrow` hides, after
       * the sites left out what they could), without links, so the issue filters can show what's in
       * it. Not kept in the ticket cache.
       */
      overview?: RawSiteData[];
      /** With a search cut short (`more`): what each site was asked, so a filter's values can be counted on the whole query. */
      searches?: readonly SiteSearch[];
    } & OverCapCount);

/** One site's search, as the loader sent it (the site's filter and what it could leave out included). */
export type SiteSearch = Readonly<{ siteId: string; query: string }>;

export type LoaderOptions = {
  /** The most tickets a load may draw: loaded tickets plus the ones they link to. */
  maxNodes?: number;
  /** How many tickets a query over `maxNodes` is searched for on each site, to count them. At least `maxNodes`. */
  maxOverview?: number;
  perSiteConcurrency?: number;
  keyBatchSize?: number;
};

/** How a site's part of a load ended. */
export type SiteOutcome = "loaded" | "failed";

export type LoadOptions = Readonly<{
  /** Called once per selected site as soon as its part of the load is known to be done. Must not throw. */
  onSiteDone?: (siteId: string, outcome: SiteOutcome) => void;
  /** Aborting stops the load from starting any more requests; `load` then rejects with an AbortError. */
  signal?: AbortSignal;
}>;

/** A load stopped by its AbortSignal. */
class Aborted extends Error {
  override name = "AbortError";
  constructor() {
    super("Load cancelled");
  }
}

export const isAbortError = (e: unknown): boolean => e instanceof Error && e.name === "AbortError";

class OverCap extends Error {
  constructor(
    readonly over: OverCapCount,
    readonly overview?: RawSiteData[],
    readonly searches?: readonly SiteSearch[],
  ) {
    super(`${over.uncounted ? "At least " : over.more ? "More than " : ""}${over.count} tickets`);
  }
}

type SiteState = {
  site: SiteConfig;
  issues: Map<string, RawIssue>;
  /** Other keys loaded issues were asked for under (a renamed GitHub repo) -> the issue's key. */
  aliases: Map<string, string>;
  remoteLinks: Record<string, RawRemoteLink[]>;
  linkTypes: RawLinkType[];
  priorities: RawPriority[];
};
type Ref = { siteId: string; key: string };

/** One site's answer to a JQL load's search: the query it ran, what it returned, and its total where it says one. */
type SiteAnswer = SiteSearch & Readonly<{ found: RawIssue[]; total: number | undefined }>;

/**
 * Fans out to the selected sites in parallel (at most N concurrent requests per site),
 * collects per-site errors without failing the whole load, and enforces the node cap
 * (in-scope issues plus ghosts) as soon as it is exceeded.
 */
export class MultiSiteLoader {
  private readonly maxNodes: number;
  private readonly maxOverview: number;
  private readonly perSite: number;
  private readonly batch: number;

  constructor(
    private readonly source: JiraSource,
    opts: LoaderOptions = {},
  ) {
    this.maxNodes = opts.maxNodes ?? 300;
    this.maxOverview = Math.max(opts.maxOverview ?? 2000, this.maxNodes);
    this.perSite = opts.perSiteConcurrency ?? 4;
    this.batch = opts.keyBatchSize ?? 50;
  }

  async load(scope: Scope, selected: readonly SiteConfig[], allSites: readonly SiteConfig[], opts: LoadOptions = {}): Promise<LoadResult> {
    const run = new LoadRun(this.source, selected, allSites, this.maxNodes, this.maxOverview, this.perSite, this.batch, opts);
    try {
      run.throwIfAborted();
      await run.execute(scope);
      run.throwIfAborted();
    } catch (e) {
      run.throwIfAborted();
      if (e instanceof OverCap)
        return {
          kind: "overCap",
          ...e.over,
          ...(e.overview ? { overview: e.overview } : {}),
          ...(e.searches ? { searches: e.searches } : {}),
          errors: run.errorList(),
        };
      throw e;
    }
    run.finish();
    return { kind: "ok", data: run.data(), errors: run.errorList() };
  }
}

/** `query` with the clauses leaving out what the filters hide, in the site's kind of search. */
class LoadRun {
  private readonly states = new Map<string, SiteState>();
  private readonly limits = new Map<string, LimitFunction>();
  private readonly errors = new Map<string, string>();
  /** Sites in `errors` whose load succeeded, short of everything their search matched. */
  private readonly incomplete = new Set<string>();
  private readonly linkTypesLoaded = new Map<string, Promise<void>>();
  private readonly prioritiesLoaded = new Map<string, Promise<void>>();
  private readonly reported = new Set<string>();

  constructor(
    private readonly source: JiraSource,
    selected: readonly SiteConfig[],
    private readonly allSites: readonly SiteConfig[],
    private readonly maxNodes: number,
    private readonly maxOverview: number,
    perSite: number,
    private readonly batch: number,
    private readonly opts: LoadOptions,
  ) {
    for (const site of selected) {
      this.states.set(site.id, {
        site,
        issues: new Map(),
        aliases: new Map(),
        remoteLinks: {},
        linkTypes: DEFAULT_LINK_TYPES,
        priorities: [],
      });
      this.limits.set(site.id, pLimit(perSite));
    }
  }

  async execute(scope: Scope): Promise<void> {
    if (scope.mode === "jql") return this.jql(scope.jql, scope.github ?? "", scope.narrow, scope.narrowAccounts);
    const site = this.states.get(scope.siteId)?.site;
    if (!site) {
      this.fail(scope.siteId, "Site is not selected");
      return;
    }
    if (!isTicketKey(site, scope.key)) {
      this.fail(scope.siteId, `"${scope.key}" is not a valid ticket key (expected one like ${exampleKey(site)})`);
      return;
    }
    if (scope.mode === "epic") return this.epic(scope.siteId, scope.key);
    return this.seed(scope.siteId, scope.key, Math.min(5, Math.max(1, Math.round(scope.depth))));
  }

  data(): RawSiteData[] {
    return [...this.states.values()]
      .filter((s) => s.issues.size > 0 || !this.errors.has(s.site.id))
      .map((s) => ({
        siteId: s.site.id,
        issues: [...s.issues.values()],
        remoteLinks: s.remoteLinks,
        linkTypes: s.linkTypes,
        priorities: s.priorities,
      }));
  }

  /** Reports every site not reported yet as loaded (the load succeeded). */
  finish(): void {
    for (const siteId of this.states.keys()) this.report(siteId, "loaded");
  }

  throwIfAborted(): void {
    if (this.opts.signal?.aborted) throw new Aborted();
  }

  private report(siteId: string, outcome: SiteOutcome): void {
    if (this.reported.has(siteId)) return;
    this.reported.add(siteId);
    try {
      this.opts.onSiteDone?.(siteId, outcome);
    } catch (e) {
      console.error("onSiteDone failed", e); // progress is cosmetic; never fail the load over it
    }
  }

  errorList(): SiteError[] {
    return [...this.errors].map(([siteId, message]) =>
      this.incomplete.has(siteId) ? { siteId, message, incomplete: true } : { siteId, message },
    );
  }

  // ---- modes ---------------------------------------------------------------

  /**
   * Searches every site first, so a query over the cap is counted across all of them (up to
   * `maxOverview` each) before any ticket's links are loaded; only a query that fits loads further.
   * `narrow` keeps the tickets the issue filters show: each site's search leaves out what it can
   * of what they hide (narrowJql, narrowGitHub), and Domino drops the rest. That only works on a
   * complete search: with a site cut short, what it left out can't be filtered, so the scope
   * stays over the cap. The overview is then of the narrowed search.
   */
  private async jql(
    jql: string,
    github: string,
    narrow?: IssueFilters,
    accounts: Readonly<Record<string, AssigneeAccounts>> = {},
  ): Promise<void> {
    const searched = await Promise.all(
      [...this.states.values()].map(async ({ site }): Promise<SiteAnswer | "no query" | "failed"> => {
        const isGitHub = siteKindOf(site) === "github";
        const q = isGitHub ? combineGitHubQuery(site.baseJql ?? "", github) : combineJql(site.baseJql ?? "", jql);
        if (!q) {
          const kind = isGitHub ? "GitHub search" : "JQL";
          this.fail(site.id, `Nothing to load: type a ${kind} query above, or set this site's "Always filter by" ${kind} in Settings`);
          return "no query";
        }
        // The site leaves out what it can of what the filters hide; `narrowed` drops the rest.
        const narrowed =
          !narrow || !hasIssueFilters(narrow)
            ? q
            : isGitHub
              ? combineGitHubQuery(q, narrowGitHub(narrow))
              : combineJql(
                  q,
                  narrowJql(narrow, await this.jiraNames(site.id), Object.hasOwn(accounts, site.id) ? accounts[site.id] : undefined),
                );
        const search = (query: string): Promise<SearchResult> =>
          this.call(site.id, () => this.source.fetchByJql(site.id, query, this.maxOverview + 1));
        let query = narrowed;
        let result: SearchResult = { issues: [] };
        const ok = await this.guard(site.id, async () => {
          result = await search(narrowed).catch((e: unknown) => {
            if (narrowed === q || e instanceof Aborted || e instanceof OverCap) throw e;
            // Jira rejects a status, type or priority it doesn't have (another site's): Domino filters instead.
            query = q;
            return search(q);
          });
        });
        return ok ? { siteId: site.id, query, found: result.issues, total: result.total } : "failed";
      }),
    );
    const done = searched.filter((s) => typeof s === "object");
    // A site stopped short when GitHub's search (at most 1,000) returned fewer than its total, or Jira's
    // had more than maxOverview (which is at least maxNodes, so that site is over on its own).
    const sized = done.map((s) => ({ ...s, returned: s.found.length, short: this.isShort(s) }));
    const anyShort = sized.some((s) => s.short);
    const filtering = narrow !== undefined && hasIssueFilters(narrow);
    // A site short of a total it didn't say has more than was counted.
    const more = sized.some((s) => s.short && s.total === undefined);
    // The filters narrow only a complete search: with a site short, they can't say what the rest would
    // show, so all it returned loads (when that fits), the site saying it's incomplete.
    const unnarrowable = more || (anyShort && filtering);
    const kept = sized.map((s) => ({ ...s, found: unnarrowable ? s.found : this.narrowed(s.siteId, s.found, narrow) }));
    const count = kept.reduce((n, s) => n + (s.short ? (s.total ?? this.maxOverview) : s.found.length), 0);
    // A site whose search failed went uncounted, so an over-cap count is a lower bound; the failure alone isn't over.
    const uncounted = searched.includes("failed");
    if (count > this.maxNodes || more) {
      const about = more ? await this.estimate(done) : undefined;
      throw new OverCap(
        {
          counted: "matches",
          count,
          more: more || uncounted,
          ...(uncounted ? { uncounted: true } : {}),
          ...(anyShort ? { short: true } : {}),
          ...(filtering ? { searchedWith: narrow } : {}),
          ...(about === undefined ? {} : { about }),
        },
        await this.overviewOf(done),
        more || anyShort ? done.map(({ siteId, query }) => ({ siteId, query })) : undefined,
      );
    }
    try {
      await Promise.all(
        kept.map(async ({ siteId, found, returned, total, short }) => {
          const ok = await this.guard(siteId, () => this.addFull(siteId, found));
          if (ok && short && total !== undefined && !this.errors.has(siteId)) {
            this.incomplete.add(siteId);
            this.errors.set(
              siteId,
              `The search returned only ${returned.toLocaleString()} of the ${total.toLocaleString()} tickets it matched: narrow the query to load them all`,
            );
          }
          // JQL loads don't expand into other sites, so this site is done.
          if (ok) this.report(siteId, "loaded");
        }),
      );
    } catch (e) {
      // Over with the tickets they link to: the filters can still count, and narrow, what the search found.
      // A site cut short still is, so the UI says the search is incomplete rather than offering to narrow it;
      // and a site whose search failed still went uncounted, so the sites' counts would miss it.
      if (e instanceof OverCap && !e.overview)
        throw new OverCap(
          { ...e.over, ...(anyShort ? { short: true } : {}), ...(uncounted ? { uncounted: true } : {}) },
          await this.overviewOf(done),
          // With a site cut short, the sites count the filters' values over the whole query.
          anyShort ? done.map(({ siteId, query }) => ({ siteId, query })) : undefined,
        );
      throw e;
    }
  }

  private async epic(siteId: string, key: string): Promise<void> {
    const ok = await this.guard(siteId, async () => {
      const filter = getOrThrow(this.states, siteId).site.baseJql?.trim() || undefined;
      const { children } = await this.call(siteId, () => this.source.fetchEpic(siteId, key, filter));
      await this.addFull(siteId, children);
    });
    if (!ok) return;
    // One hop: whatever the children link to (in selected sites) also becomes a full node.
    const children = [...getOrThrow(this.states, siteId).issues.values()].map((i) => ({ siteId, key: i.key }));
    await this.expand(children);
  }

  private async seed(siteId: string, key: string, depth: number): Promise<void> {
    // Expansion starts from the key the site returned, which can differ (GitHub's case, a renamed repo).
    let rootKey = key;
    const ok = await this.guard(siteId, async () => {
      const issue = await this.call(siteId, () => this.source.fetchIssue(siteId, key));
      rootKey = issue.key;
      await this.addFull(siteId, [issue]);
    });
    if (!ok) return;
    let frontier: Ref[] = [{ siteId, key: rootKey }];
    for (let d = 1; d <= depth && frontier.length; d++) {
      this.throwIfAborted();
      frontier = await this.expand(frontier);
    }
  }

  /** Loads the not-yet-loaded neighbours of `refs` (restricted to selected sites) as full nodes. Returns them. */
  private async expand(refs: readonly Ref[]): Promise<Ref[]> {
    const wanted = new Map<string, Set<string>>();
    for (const ref of refs) {
      for (const n of this.neighbours(ref)) {
        const st = this.states.get(n.siteId);
        if (!st || this.knownOnAddress(st, n.key) || this.errors.has(n.siteId)) continue;
        const keys = wanted.get(n.siteId) ?? new Set<string>();
        wanted.set(n.siteId, keys.add(n.key));
      }
    }
    const added: Ref[] = [];
    await Promise.all(
      [...wanted].map(async ([siteId, keys]) => {
        const byHome = new Map<string, RawIssue[]>();
        const fetched = await this.guard(siteId, async () => {
          for (const i of await this.fetchKeys(siteId, [...keys])) {
            const home = this.homeOf(siteId, i);
            if (home) byHome.set(home, [...(byHome.get(home) ?? []), i]);
          }
        });
        if (!fetched) return;
        // Loading a ticket's links uses its home site's account: a failure there is that site's.
        await Promise.all(
          [...byHome].map(async ([home, issues]) => {
            await this.guard(home, async () => {
              const loaded = home === siteId ? issues : await this.refetched(home, issues);
              await this.addFull(home, loaded);
              added.push(...loaded.map((i) => ({ siteId: home, key: i.key })));
            });
          }),
        );
      }),
    );
    return added;
  }

  // ---- helpers -------------------------------------------------------------

  private narrowed(siteId: string, found: readonly RawIssue[], narrow: IssueFilters | undefined): RawIssue[] {
    if (!narrow || !hasIssueFilters(narrow)) return [...found];
    const { site } = getOrThrow(this.states, siteId);
    return found.filter((i) => passesIssueFilters(issueNode(i, site), narrow));
  }

  /**
   * About how many tickets the searches match: the sites' own estimate for any that had more than
   * was searched, the rest as found. Undefined when a site couldn't say (an estimate is only a nicety).
   */
  private async estimate(searched: readonly SiteAnswer[]): Promise<number | undefined> {
    try {
      const counts = await Promise.all(
        searched.map((s) =>
          // A site that says its total (GitHub) needs no second search.
          s.total === undefined && this.isShort(s)
            ? this.call(s.siteId, () => this.source.countByJql(s.siteId, s.query))
            : Promise.resolve(s.total ?? s.found.length),
        ),
      );
      return counts.reduce((a, b) => a + b, 0);
    } catch (e) {
      if (e instanceof Aborted) throw e;
      return undefined;
    }
  }

  /** Whether a site's search stopped before all it matched: past its total, or (with none) past `maxOverview`. */
  private isShort({ found, total }: SiteAnswer): boolean {
    return total === undefined ? found.length > this.maxOverview : total > found.length;
  }

  /** What a search over the cap found, as site data without links, with each site's priority order for the filters. */
  private async overviewOf(searched: readonly { siteId: string; found: readonly RawIssue[] }[]): Promise<RawSiteData[]> {
    await Promise.all(searched.map((s) => this.ensurePriorities(s.siteId)));
    return searched.map(({ siteId, found }) => ({
      siteId,
      // Without their links, so building the overview's nodes makes no placeholders or edges past the cap.
      issues: found.map((i) => ({ ...i, fields: { ...i.fields, issuelinks: [] } })),
      remoteLinks: {},
      linkTypes: DEFAULT_LINK_TYPES,
      priorities: getOrThrow(this.states, siteId).priorities,
    }));
  }

  private neighbours({ siteId, key }: Ref): Ref[] {
    const st = this.states.get(siteId);
    const issue = st?.issues.get(key);
    if (!st || !issue) return [];
    const out: Ref[] = [];
    for (const l of issue.fields.issuelinks ?? []) {
      const other = l.outwardIssue ?? l.inwardIssue;
      if (other) out.push({ siteId: this.linkedSiteId(st, other.key), key: other.key });
    }
    for (const rl of st.remoteLinks[key] ?? []) {
      const m = matchRemoteUrl(rl.object.url, this.allSites, st.site);
      if (m?.kind === "site") out.push({ siteId: m.siteId, key: m.key });
    }
    return out;
  }

  /** The site a ticket linked from `st` loads on: `st` itself for a key it already has a ticket under (a renamed repo's). */
  private linkedSiteId(st: SiteState, key: string): string {
    return st.aliases.has(key) ? st.site.id : linkedSite(st.site, key, this.allSites).id;
  }

  /**
   * The selected site a fetched ticket belongs on. GitHub answers a renamed repo's old key under the
   * new name, which can fall outside the site that asked: it goes to the selected site on that
   * address covering the new name, or nowhere (its link stays a placeholder).
   */
  private homeOf(siteId: string, issue: RawIssue): string | undefined {
    const { site } = getOrThrow(this.states, siteId);
    if (siteKindOf(site) !== "github" || coverageOf(site, issue.key) !== "none") return siteId;
    const covering = this.selectedSiblings(site).filter((s) => coverageOf(s, issue.key) !== "none");
    return siteForKey(covering, issue.key)?.id;
  }

  /**
   * Tickets that moved to `home` (a renamed repo's), asked for again through it: the site keeps what it
   * last fetched, maybe from an earlier load, and their links are read from that. They keep the keys
   * they were asked for under.
   */
  private async refetched(home: string, moved: readonly RawIssue[]): Promise<RawIssue[]> {
    // A batch can ask for one ticket under several old names: each comes back as its own answer.
    const aliases = new Map<string, readonly string[]>();
    for (const i of moved) aliases.set(i.key, [...(aliases.get(i.key) ?? []), ...(i.aliases ?? [])]);
    return (await this.fetchKeys(home, [...aliases.keys()])).map((i) => ({
      ...i,
      aliases: [...new Set([...(i.aliases ?? []), ...(aliases.get(i.key) ?? [])])],
    }));
  }

  /**
   * Whether `st` already has a ticket under this key (its own, or a renamed repo's old one), or a site on its
   * address has it as a renamed repo's old key and `st`'s filter keeps out the new name. Overlapping sites
   * each load their own copy of a ticket, so a sibling's copy `st` could load doesn't count.
   */
  private knownOnAddress(st: SiteState, key: string): boolean {
    if (st.issues.has(key) || st.aliases.has(key)) return true;
    return this.selectedSiblings(st.site).some((s) => {
      const canonical = getOrThrow(this.states, s.id).aliases.get(key);
      return canonical !== undefined && coverageOf(st.site, canonical) === "none";
    });
  }

  /** The selected sites sharing `site`'s address (`site` among them when it's selected). */
  private selectedSiblings(site: SiteConfig): readonly SiteConfig[] {
    return siblingsOf(
      site,
      [...this.states.values()].map((s) => s.site),
    );
  }

  private async fetchKeys(siteId: string, keys: string[]): Promise<RawIssue[]> {
    const { site } = getOrThrow(this.states, siteId);
    const safe = keys.filter((k) => isTicketKey(site, k));
    const chunks: string[][] = [];
    for (let i = 0; i < safe.length; i += this.batch) chunks.push(safe.slice(i, i + this.batch));
    const results = await Promise.all(
      // Linked issues the site filter excludes aren't fetched; they stay ghosts.
      chunks.map((c) => this.call(siteId, () => this.source.fetchByKeys(siteId, c, site.baseJql))),
    );
    return results.flat();
  }

  private async addFull(siteId: string, issues: readonly RawIssue[]): Promise<void> {
    const st = getOrThrow(this.states, siteId);
    await Promise.all([this.ensureLinkTypes(siteId), this.ensurePriorities(siteId)]);
    const fresh = issues.filter((i) => !st.issues.has(i.key));
    for (const i of fresh) st.issues.set(i.key, i);
    for (const i of issues) {
      const stored = getOrThrow(st.issues, i.key);
      const aliases = [...new Set([...(stored.aliases ?? []), ...(i.aliases ?? [])])];
      if (aliases.length > (stored.aliases?.length ?? 0)) st.issues.set(i.key, { ...stored, aliases }); // also asked for under another key
      for (const alias of aliases) st.aliases.set(alias, i.key);
    }
    this.checkCap();
    await Promise.all(
      fresh.map(async (i) => {
        st.remoteLinks[i.key] = await this.call(siteId, () => this.source.fetchRemoteLinks(siteId, i.key));
      }),
    );
    this.checkCap();
  }

  private ensureLinkTypes(siteId: string): Promise<void> {
    let p = this.linkTypesLoaded.get(siteId);
    if (!p) {
      p = this.call(siteId, () => this.source.fetchLinkTypes(siteId)).then(
        (types) => {
          if (types.length) getOrThrow(this.states, siteId).linkTypes = types;
        },
        () => undefined, // fall back to Jira's defaults
      );
      this.linkTypesLoaded.set(siteId, p);
    }
    return p;
  }

  /** The site's status and priority names, for the filters' search clauses: none it couldn't list. */
  private async jiraNames(siteId: string): Promise<JiraNames> {
    const [statuses] = await Promise.all([
      this.call(siteId, () => this.source.fetchStatuses(siteId)).catch((e: unknown): RawStatusDef[] => {
        if (e instanceof Aborted) throw e;
        return [];
      }),
      this.ensurePriorities(siteId),
    ]);
    return {
      statuses: new Set(statuses.map((s) => s.name)),
      priorities: new Set(getOrThrow(this.states, siteId).priorities.flatMap((p) => p.name ?? [])),
    };
  }

  private ensurePriorities(siteId: string): Promise<void> {
    let p = this.prioritiesLoaded.get(siteId);
    if (!p) {
      p = this.call(siteId, () => this.source.fetchPriorities(siteId)).then(
        (priorities) => {
          getOrThrow(this.states, siteId).priorities = priorities;
        },
        () => undefined, // without the site's order, priorities still show; the filter lists them by count
      );
      this.prioritiesLoaded.set(siteId, p);
    }
    return p;
  }

  /** Distinct in-scope issues plus every issue they reference (future ghosts). */
  private nodeCount(): number {
    const uids = new Set<string>();
    // A key some loaded issue on that address was also asked for under (a renamed repo) counts as that issue,
    // the routed site's own copy when it has one (as buildGraph draws it); the routed site needn't be selected.
    const uid = (siteId: string, key: string): string => {
      const site = this.states.get(siteId)?.site ?? this.allSites.find((s) => s.id === siteId);
      const owner = site && this.selectedSiblings(site).find((s) => getOrThrow(this.states, s.id).aliases.has(key));
      if (!owner) return uidOf(siteId, key);
      const canonical = getOrThrow(getOrThrow(this.states, owner.id).aliases, key);
      return uidOf(this.states.get(siteId)?.issues.has(canonical) ? siteId : owner.id, canonical);
    };
    for (const st of this.states.values()) {
      for (const i of st.issues.values()) {
        uids.add(uidOf(st.site.id, i.key));
        for (const l of i.fields.issuelinks ?? []) {
          const other = l.outwardIssue ?? l.inwardIssue;
          if (other) uids.add(uid(this.linkedSiteId(st, other.key), other.key));
        }
        for (const rl of st.remoteLinks[i.key] ?? []) {
          const m = matchRemoteUrl(rl.object.url, this.allSites, st.site);
          if (m) uids.add(m.kind === "site" ? uid(m.siteId, m.key) : uidOf(m.host, m.key));
        }
      }
    }
    return uids.size;
  }

  private checkCap(): void {
    const count = this.nodeCount();
    if (count > this.maxNodes) throw new OverCap({ counted: "nodes", count, more: true });
  }

  /** Queues a request for the site; once aborted, queued requests never start. */
  private call<T>(siteId: string, fn: () => Promise<T>): Promise<T> {
    const limit = getOrThrow(this.limits, siteId);
    return limit(() => {
      this.throwIfAborted();
      return fn();
    });
  }

  /** Runs `fn`; records a site error on failure. OverCap and aborts always propagate. Returns success. */
  private async guard(siteId: string, fn: () => Promise<void>): Promise<boolean> {
    try {
      await fn();
      return true;
    } catch (e) {
      if (e instanceof OverCap || e instanceof Aborted) throw e;
      this.fail(siteId, errorMessage(e));
      return false;
    }
  }

  private fail(siteId: string, message: string): void {
    if (!this.errors.has(siteId)) this.errors.set(siteId, message);
    this.report(siteId, "failed");
  }
}
