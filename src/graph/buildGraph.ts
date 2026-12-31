import { siteKindOf, type SiteConfig } from "../config/types";
import type { RawIssue, RawLinkedIssue, RawPriority, RawSiteData, RawStatusCategoryKey, RawVersion } from "../data/jiraTypes";
import { addressId, linkedSite, siblingsOf } from "../data/siteScope";
import { ticketUrl } from "../data/ticketKey";
import { getOrThrow } from "../lib/guards";
import { findCycles } from "./cycles";
import { DEFAULT_LINK_TYPES, kindOf, resolveRelationship } from "./linkTypes";
import { matchRemoteUrl } from "./remoteUrl";
import type { EpicRef, Graph, GraphEdge, GraphNode, Priority, Release, StatusCategory } from "./types";
import { toDay } from "./schedule";
import { uidOf } from "./types";

export type BuildInput = {
  /** Every configured site, including disabled ones (used to label ghosts and match remote URLs). */
  sites: readonly SiteConfig[];
  /** Raw data for the sites that loaded successfully. */
  data: readonly RawSiteData[];
};

export function statusCategoryOf(status: { statusCategory?: { key: RawStatusCategoryKey } } | undefined): StatusCategory {
  switch (status?.statusCategory?.key) {
    case "new":
      return "todo";
    case "indeterminate":
      return "inprogress";
    case "done":
      return "done";
    default:
      return "unknown";
  }
}

/** Each priority id's place in the site's order (most severe first). */
type PriorityRanks = ReadonlyMap<string, number>;

function priorityRanks(priorities: readonly unknown[] | undefined): PriorityRanks {
  const idOf = (p: unknown): unknown => (p && typeof p === "object" && "id" in p ? p.id : undefined);
  return new Map(
    (priorities ?? []).flatMap((p, rank) => {
      const id = idOf(p);
      return typeof id === "string" ? [[id, rank] as const] : [];
    }),
  );
}

/** Icons are drawn as <img>; only https and inline images are worth trying. */
const SAFE_ICON = /^(https:|data:image\/)/i;

/** A rank a priority carries itself (GitHub's), if it's a usable one. */
const ownRank = (rank: unknown): number | undefined => (typeof rank === "number" && Number.isInteger(rank) && rank >= 0 ? rank : undefined);

/** The priority, if Jira sent one with a usable name (the JSON arrives unvalidated). */
function priorityOf(p: RawPriority | null | undefined, ranks: PriorityRanks): Priority | undefined {
  const name = typeof p?.name === "string" ? p.name.trim() : "";
  if (!p || !name) return undefined;
  return {
    name,
    iconUrl: typeof p.iconUrl === "string" && SAFE_ICON.test(p.iconUrl) ? p.iconUrl : undefined,
    rank: (typeof p.id === "string" ? ranks.get(p.id) : undefined) ?? ownRank(p.rank),
  };
}

const isEpicType = (t: { name?: string; hierarchyLevel?: number } | undefined): boolean =>
  !!t && (t.hierarchyLevel !== undefined ? t.hierarchyLevel === 1 : t.name?.toLowerCase() === "epic");

/**
 * Direct epic of an issue, when knowable from the issue alone: itself if it's an epic, its parent if the
 * parent is an epic, else the legacy Epic Link. A sub-task (parent is a story) returns `{ viaParent }`
 * so the caller can inherit the story's epic once every issue is known.
 */
function directEpic(issue: RawIssue, site: SiteConfig): EpicRef | { viaParent: string } | undefined {
  const f = issue.fields;
  const ref = (key: string, summary?: string): EpicRef => ({ uid: uidOf(site.id, key), key, summary, url: ticketUrl(site, key) });
  if (isEpicType(f.issuetype)) return ref(issue.key, f.summary);
  if (f.parent) {
    if (isEpicType(f.parent.fields.issuetype)) return ref(f.parent.key, f.parent.fields.summary);
    return { viaParent: uidOf(site.id, f.parent.key) };
  }
  if (typeof f.customfield_10014 === "string" && f.customfield_10014) return ref(f.customfield_10014);
  return undefined;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** One fix version, if it's well-formed and not archived (the JSON arrives unvalidated). */
function releaseOf(raw: unknown, site: SiteConfig): Release[] {
  if (!raw || typeof raw !== "object") return [];
  const v: Partial<Record<keyof RawVersion, unknown>> = raw;
  if (typeof v.id !== "string" || typeof v.name !== "string" || v.archived === true) return [];
  const date = typeof v.releaseDate === "string" && DAY.test(v.releaseDate) ? v.releaseDate : undefined;
  return [{ uid: `${site.id}:version:${v.id}`, siteId: site.id, name: v.name, date, released: v.released === true }];
}

function releasesOf(versions: unknown, site: SiteConfig): Release[] | undefined {
  const releases = Array.isArray(versions) ? versions.flatMap((v: unknown) => releaseOf(v, site)) : [];
  return releases.length > 0 ? releases : undefined;
}

function nodeFromIssue(issue: RawIssue, site: SiteConfig, ranks: PriorityRanks): GraphNode {
  const f = issue.fields;
  const avatars = f.assignee?.avatarUrls;
  return {
    uid: uidOf(site.id, issue.key),
    siteId: site.id,
    siteLabel: site.label,
    siteColor: site.color,
    key: issue.key,
    summary: f.summary,
    issueType: f.issuetype?.name ?? "Issue",
    statusName: f.status?.name ?? "Unknown",
    statusCategory: statusCategoryOf(f.status),
    priority: priorityOf(f.priority, ranks),
    assigneeName: f.assignee?.displayName,
    assigneeAvatarUrl: avatars?.["48x48"] ?? avatars?.["24x24"],
    assigneeAccountId: f.assignee?.accountId,
    otherAssigneeAccountIds: issue.otherAssignees,
    reporterAccountId: f.reporter?.accountId,
    reporterName: f.reporter?.displayName,
    storyPoints: typeof f.customfield_10016 === "number" ? f.customfield_10016 : undefined,
    url: ticketUrl(site, issue.key),
    ghost: false,
    jiraId: issue.id,
    dates: {
      resolved: f.resolutiondate ? toDay(f.resolutiondate) : undefined,
      due: f.duedate ? f.duedate.slice(0, 10) : undefined,
      created: f.created ? toDay(f.created) : undefined,
    },
    releases: releasesOf(f.fixVersions, site),
    ...(issue.linksIncomplete === true ? { linksIncomplete: true } : {}),
  };
}

/** An issue's node on its own, without the site's priority order: enough to test it against the issue filters. */
export const issueNode = (issue: RawIssue, site: SiteConfig): GraphNode => nodeFromIssue(issue, site, new Map());

function ghostFromLinked(ref: RawLinkedIssue, site: SiteConfig, ranks: PriorityRanks): GraphNode {
  return {
    uid: uidOf(site.id, ref.key),
    siteId: site.id,
    siteLabel: site.label,
    siteColor: site.color,
    key: ref.key,
    summary: ref.fields.summary,
    issueType: ref.fields.issuetype?.name ?? "Issue",
    statusName: ref.fields.status?.name ?? "Unknown",
    statusCategory: statusCategoryOf(ref.fields.status),
    priority: priorityOf(ref.fields.priority, ranks),
    url: ticketUrl(site, ref.key),
    ghost: true,
  };
}

function ghostUnknown(
  uid: string,
  siteId: string,
  siteLabel: string,
  key: string,
  url: string,
  title?: string,
  siteColor?: string,
): GraphNode {
  return {
    uid,
    siteId,
    siteLabel,
    siteColor,
    key,
    summary: title && title !== key ? title : "Linked ticket (details not loaded)",
    issueType: "Issue",
    statusName: "Unknown",
    statusCategory: "unknown",
    url,
    ghost: true,
  };
}

/**
 * Turns raw per-site Jira data into one graph keyed by uid.
 * - Native links: normalized to outward direction, deduped by siteId + linkId (GitHub: + resolved ends).
 * - Remote links: matched to configured Jira or GitHub sites (edge) or unconfigured Jira hosts (ghost),
 *   normalized, then deduped by (source, target, linkType) so reciprocal remote links collapse.
 * - Issues referenced but not loaded become ghosts; loaded issues always win over ghosts.
 */
export function buildGraph({ sites, data }: BuildInput): Graph {
  const siteById = new Map(sites.map((s) => [s.id, s]));
  const nodes = new Map<string, GraphNode>();
  const ghosts = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  const remoteSeen = new Map<string, string>(); // triple -> edge id

  const pendingEpic = new Map<string, string>(); // sub-task uid -> parent uid
  for (const d of data) {
    const site = siteById.get(d.siteId);
    if (!site) continue;
    const ranks = priorityRanks(d.priorities);
    for (const issue of d.issues) {
      const node = nodeFromIssue(issue, site, ranks);
      const epic = directEpic(issue, site);
      if (epic && "viaParent" in epic) pendingEpic.set(node.uid, epic.viaParent);
      else node.epic = epic;
      nodes.set(node.uid, node);
    }
  }
  // Sub-tasks inherit the epic of their (loaded) parent story, up however many levels (GitHub nests
  // sub-issues); a missing story or a cycle leaves them epic-less.
  const inherited = (uid: string, seen: ReadonlySet<string>): EpicRef | undefined => {
    const parentUid = pendingEpic.get(uid);
    if (parentUid === undefined) return nodes.get(uid)?.epic;
    return seen.has(parentUid) ? undefined : inherited(parentUid, new Set([...seen, uid]));
  };
  for (const uid of pendingEpic.keys()) {
    const epic = inherited(uid, new Set());
    if (epic) getOrThrow(nodes, uid).epic = epic;
  }
  // Fill in summaries for Epic Link references when the epic itself is loaded.
  for (const n of nodes.values()) {
    if (n.epic && !n.epic.summary) n.epic = { ...n.epic, summary: nodes.get(n.epic.uid)?.summary };
  }

  // Keys a loaded ticket was also asked for under (a renamed GitHub repo) are that ticket.
  const canonical = new Map<string, string>();
  for (const d of data) {
    for (const issue of d.issues) {
      for (const alias of issue.aliases ?? []) canonical.set(uidOf(d.siteId, alias), uidOf(d.siteId, issue.key));
    }
  }
  const resolve = (uid: string): string => canonical.get(uid) ?? uid;
  /**
   * A key on a site, resolved like `resolve`, and also when another site on that address loaded the
   * ticket it names (a renamed repo's old key, asked for by the site covering the old name): to the
   * site's own copy of that ticket when it loaded one, else the other site's.
   */
  const resolveOnAddress = (siteId: string, key: string): string => {
    const own = uidOf(siteId, key);
    if (canonical.has(own)) return resolve(own);
    const owner = siblingsOf(getOrThrow(siteById, siteId), sites).find((s) => canonical.has(uidOf(s.id, key)));
    if (!owner) return own;
    const theirs = resolve(uidOf(owner.id, key));
    const ours = uidOf(siteId, getOrThrow(nodes, theirs).key);
    return nodes.has(ours) ? ours : theirs;
  };
  /** The site a key a ticket on `site` names belongs to, as a link's other end: `site` itself for a key it has a ticket under. */
  const siteNamedFrom = (site: SiteConfig, key: string): SiteConfig =>
    canonical.has(uidOf(site.id, key)) ? site : linkedSite(site, key, sites);
  // A parent is found like a link's other end: on the site covering it, under the key it's loaded as.
  for (const d of data) {
    const site = siteById.get(d.siteId);
    if (!site) continue;
    for (const issue of d.issues) {
      const parentKey = issue.fields.parent?.key;
      const node = nodes.get(uidOf(site.id, issue.key));
      if (parentKey && node) node.parentUid = resolveOnAddress(siteNamedFrom(site, parentKey).id, parentKey);
    }
  }
  const addGhost = (g: GraphNode): void => {
    if (!nodes.has(g.uid) && !ghosts.has(g.uid) && !canonical.has(g.uid)) ghosts.set(g.uid, g);
  };
  const siteOf = (uid: string): string | undefined => (nodes.get(uid) ?? ghosts.get(uid))?.siteId;

  for (const d of data) {
    const site = siteById.get(d.siteId);
    if (!site) continue;
    const linkTypes = d.linkTypes.length ? d.linkTypes : DEFAULT_LINK_TYPES;
    const ranks = priorityRanks(d.priorities);
    const isGitHub = siteKindOf(site) === "github";
    // Sites sharing an address each see links on that one instance: edges are named by the address, so a
    // link both ends report counts once. Overlapping sites load their own copies of tickets, so on a shared
    // address a Jira edge is also named by its resolved ends: each copy keeps its link.
    const instance = addressId(site, sites);
    const shared = sites.some((s) => s.id !== site.id && addressId(s, sites) === instance);

    for (const issue of d.issues) {
      const self = uidOf(site.id, issue.key);

      for (const link of issue.fields.issuelinks ?? []) {
        const other = link.outwardIssue ?? link.inwardIssue;
        if (!other) continue;
        // A key this site already has a ticket under (a renamed repo's old one) stays here, whatever its owner.
        const otherSite = siteNamedFrom(site, other.key);
        const otherUid = resolveOnAddress(otherSite.id, other.key);
        if (otherUid === self) continue; // a renamed ticket's link to its own old key
        // A key that resolved to a ticket loaded under another one needs no placeholder.
        if (otherUid === uidOf(otherSite.id, other.key)) addGhost(ghostFromLinked(other, otherSite, ranks));
        // outwardIssue on this issue means "this <outward> other".
        const [source, target] = link.outwardIssue ? [self, otherUid] : [otherUid, self];
        // GitHub link ids are built from keys, which can be a renamed repo's old ones: its edges are
        // identified by the ends they resolve to instead (either order for a symmetric link). Jira's are real ids.
        const ends = link.type.inward === link.type.outward ? [source, target].sort() : [source, target];
        const id = isGitHub
          ? `${instance}:link:${link.type.name.toLowerCase()}:${ends.join(">")}`
          : `${instance}:link:${link.id}${shared ? `:${ends.join(">")}` : ""}`;
        if (edges.has(id)) continue;
        edges.set(id, {
          id,
          source,
          target,
          kind: kindOf(link.type),
          linkType: link.type.outward.toLowerCase(),
          linkId: link.id,
          crossSite: false,
        });
      }

      for (const rl of d.remoteLinks[issue.key] ?? []) {
        const match = matchRemoteUrl(rl.object.url, sites, site);
        if (!match) continue;
        let otherUid: string;
        if (match.kind === "site") {
          otherUid = resolveOnAddress(match.siteId, match.key);
          const s = getOrThrow(siteById, match.siteId);
          addGhost(ghostUnknown(otherUid, s.id, s.label, match.key, ticketUrl(s, match.key), rl.object.title, s.color));
        } else {
          otherUid = uidOf(match.host, match.key);
          addGhost(ghostUnknown(otherUid, match.host, match.host, match.key, match.url, rl.object.title));
        }
        if (otherUid === self) continue;
        const rel = resolveRelationship(rl.relationship, linkTypes);
        const [source, target] = rel.inward ? [otherUid, self] : [self, otherUid];
        const pair = rel.symmetric ? [source, target].sort() : [source, target];
        const triple = `${pair[0]}|${pair[1]}|${rel.linkType}`;
        if (remoteSeen.has(triple)) continue;
        const id = `${site.id}:remote:${rl.id}`;
        remoteSeen.set(triple, id);
        edges.set(id, {
          id,
          source,
          target,
          kind: rel.kind,
          linkType: rel.linkType,
          linkId: `remote:${rl.id}`,
          crossSite: false, // set below once both endpoints are known
        });
      }
    }
  }

  const allNodes = [...nodes.values(), ...ghosts.values()];
  for (const n of allNodes) {
    if (siteById.get(n.siteId)?.kind === "github") n.siteKind = "github";
  }
  const allEdges = [...edges.values()].map((e) => ({ ...e, crossSite: siteOf(e.source) !== siteOf(e.target) }));
  const { cycles, cycleEdgeIds, brokenEdgeIds } = findCycles(allNodes, allEdges);
  return { nodes: allNodes, edges: allEdges, cycles, cycleEdgeIds, brokenEdgeIds };
}
