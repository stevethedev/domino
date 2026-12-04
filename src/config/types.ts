export type SiteAuth =
  | { type: "apiToken"; email: string; secretRef: string } // secretRef names an OS keychain entry
  | { type: "oauth3lo" }
  | { type: "githubToken"; secretRef: string }; // a GitHub personal access token

/** A Jira Cloud site, or a GitHub host (github.com or GitHub Enterprise Server). */
export type SiteKind = "jira" | "github";

export type SiteConfig = {
  id: string;
  /** Absent on Jira sites (every site was Jira before GitHub support). */
  kind?: SiteKind;
  label: string;
  baseUrl: string;
  cloudId?: string;
  auth: SiteAuth;
  color: string;
  enabled: boolean;
  /** Always ANDed onto every search on this site, e.g. `project = CHANGE`; on GitHub, a search like `org:acme`. */
  baseJql?: string;
};

export const siteKindOf = (site: Pick<SiteConfig, "kind">): SiteKind => site.kind ?? "jira";

/** Where Jira data comes from: bundled fixtures or live Jira REST v3 (via the Rust core). */
export type BackendKind = "mock" | "jira";

/** How many tickets a load may bring in (the config file's `limits`; absent while it holds the defaults). */
export type Limits = Readonly<{
  /** The most tickets a scope may draw: loaded tickets plus the ones they link to. */
  maxTickets: number;
  /** How many tickets a query over `maxTickets` is searched for on each site, to count them. */
  maxOverviewTickets: number;
}>;

export const DEFAULT_LIMITS: Limits = { maxTickets: 300, maxOverviewTickets: 2000 };
/** The range the Rust core clamps `maxTickets` to (config.rs `Limits`). */
export const MAX_TICKETS_RANGE = { min: 10, max: 2000 } as const;
/** The most `maxOverviewTickets` can be; the least is `maxTickets`. */
export const MAX_OVERVIEW_TICKETS = 10_000;

export type DominoConfig = {
  sites: SiteConfig[];
  defaultSiteIds: string[];
  backend: BackendKind;
  limits?: Limits;
};

export const limitsOf = (config: Pick<DominoConfig, "limits">): Limits => config.limits ?? DEFAULT_LIMITS;

export type OAuthStatus = { appConfigured: boolean; connected: boolean };

/** The config file: where it is, and why it couldn't be used (the app then runs on an empty config). */
export type ConfigFileStatus = Readonly<{ problem: string | null; path: string }>;

export type HealthStatus = { state: "unknown" } | { state: "checking" } | { state: "ok" } | { state: "error"; message: string };
