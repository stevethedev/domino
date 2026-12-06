import type { GhNode, GhViewer } from "./githubTypes";

/** A search's nodes, with how many it matched in all (GitHub returns at most 1,000 of them). */
export type GhSearchPage = Readonly<{ nodes: GhNode[]; total?: number }>;

/** Raw GitHub data for one site at a time: the Rust core's `gh_*` commands. */
export interface GitHubApi {
  /** Issues and pull requests matching a GitHub search; stops after `maxResults`. */
  search(siteId: string, query: string, maxResults?: number): Promise<GhSearchPage>;
  /** How many issues and pull requests a GitHub search matches, without fetching them. */
  count(siteId: string, query: string): Promise<number>;
  /** Issues and pull requests by key (`owner/repo#12`), each with its `requestedKey`; ones that don't exist are left out. */
  issues(siteId: string, keys: readonly string[]): Promise<GhNode[]>;
  subIssues(siteId: string, key: string): Promise<GhNode[]>;
  viewer(siteId: string): Promise<GhViewer>;
}
