import { describe, expect, it } from "vitest";
import type { SiteConfig } from "../../config/types";
import type { RawIssue, RawLinkedIssue, RawPriority } from "../../data/jiraTypes";
import { defined } from "../../lib/guards";
import { buildGraph } from "../buildGraph";
import { matchRemoteUrl } from "../remoteUrl";
import { resolveRelationship } from "../linkTypes";
import { BLOCKS, DUPLICATE, RELATES, data, issue, link, remote, site } from "./helpers";

const A = site("a");
const B = site("b");

describe("uid identity", () => {
  it("keeps the same key on two sites as two distinct nodes", () => {
    const g = buildGraph({ sites: [A, B], data: [data("a", [issue("CORE-7")]), data("b", [issue("CORE-7", "done")])] });
    expect(g.nodes.map((n) => n.uid).sort()).toEqual(["a:CORE-7", "b:CORE-7"]);
    expect(
      defined(
        g.nodes.find((n) => n.uid === "b:CORE-7"),
        "node",
      ).statusCategory,
    ).toBe("done");
  });

  it("does not connect same-key issues across sites via native links", () => {
    const a7 = issue("CORE-7");
    const a8 = issue("CORE-8");
    link("1", BLOCKS, a7, a8);
    const g = buildGraph({ sites: [A, B], data: [data("a", [a7, a8]), data("b", [issue("CORE-7")])] });
    expect(g.edges).toHaveLength(1);
    expect(g.edges[0]).toMatchObject({ source: "a:CORE-7", target: "a:CORE-8", crossSite: false });
  });
});

describe("direction normalization and dedup", () => {
  it("turns both sides of a native link into exactly one outward edge", () => {
    const x = issue("X-1");
    const y = issue("X-2");
    link("100", BLOCKS, x, y); // X-1 blocks X-2
    const g = buildGraph({ sites: [A], data: [data("a", [y, x])] }); // order must not matter
    expect(g.edges).toEqual([
      expect.objectContaining({ source: "a:X-1", target: "a:X-2", kind: "blocks", linkType: "blocks", linkId: "100" }),
    ]);
  });

  it("normalizes when only the inward side is loaded", () => {
    const x = issue("X-1");
    const y = issue("X-2");
    link("100", BLOCKS, x, y, { out: false, in: true });
    const g = buildGraph({ sites: [A], data: [data("a", [y])] });
    expect(g.edges[0]).toMatchObject({ source: "a:X-1", target: "a:X-2" });
    expect(
      defined(
        g.nodes.find((n) => n.uid === "a:X-1"),
        "node",
      ).ghost,
    ).toBe(true);
  });

  it("dedups by siteId + linkId, so equal link ids on two sites stay separate", () => {
    const [a1, a2, b1, b2] = [issue("P-1"), issue("P-2"), issue("P-1"), issue("P-2")];
    link("10001", BLOCKS, a1, a2);
    link("10001", BLOCKS, b1, b2);
    const g = buildGraph({ sites: [A, B], data: [data("a", [a1, a2]), data("b", [b1, b2])] });
    expect(g.edges.map((e) => e.id).sort()).toEqual(["a:link:10001", "b:link:10001"]);
  });

  it("maps duplicates and clones to the duplicates kind and relates to relates", () => {
    const [p, q, r] = [issue("P-1"), issue("P-2"), issue("P-3")];
    link("1", DUPLICATE, p, q);
    link("2", RELATES, q, r);
    const g = buildGraph({ sites: [A], data: [data("a", [p, q, r])] });
    expect(g.edges.map((e) => [e.linkId, e.kind]).sort()).toEqual([
      ["1", "duplicates"],
      ["2", "relates"],
    ]);
  });
});

describe("remote links", () => {
  it("draws one edge for a GitHub link both ends report, when one end knows the other by an old key", () => {
    // acme/old was renamed acme/new: acme/web#1 still links acme/old#2, which answers as acme/new#2.
    const gh: SiteConfig = { ...site("gh"), kind: "github" };
    const ref = (key: string): RawLinkedIssue => ({ id: key, key, fields: { summary: key } });
    const one = issue("acme/web#1");
    const two: RawIssue = { ...issue("acme/new#2"), aliases: ["acme/old#2"] };
    one.fields.issuelinks = [
      { id: "relates:acme/old#2|acme/web#1", type: RELATES, outwardIssue: ref("acme/old#2") },
      { id: "blocks:acme/web#1>acme/old#2", type: BLOCKS, outwardIssue: ref("acme/old#2") },
    ];
    two.fields.issuelinks = [
      { id: "relates:acme/new#2|acme/web#1", type: RELATES, outwardIssue: ref("acme/web#1") },
      { id: "blocks:acme/web#1>acme/new#2", type: BLOCKS, inwardIssue: ref("acme/web#1") },
    ];
    const g = buildGraph({ sites: [gh], data: [data("gh", [one, two])] });
    expect(g.edges.map((e) => [e.kind, e.source, e.target])).toEqual([
      ["relates", "gh:acme/web#1", "gh:acme/new#2"],
      ["blocks", "gh:acme/web#1", "gh:acme/new#2"],
    ]);
  });

  it("draws no edge from a GitHub ticket to its own old key", () => {
    // acme/old was renamed acme/new: the ticket's body still mentions itself as acme/old#1.
    const gh: SiteConfig = { ...site("gh"), kind: "github" };
    const self: RawIssue = { ...issue("acme/new#1"), aliases: ["acme/old#1"] };
    self.fields.issuelinks = [
      {
        id: "relates:acme/new#1|acme/old#1",
        type: RELATES,
        outwardIssue: { id: "acme/old#1", key: "acme/old#1", fields: { summary: "" } },
      },
    ];
    expect(buildGraph({ sites: [gh], data: [data("gh", [self])] }).edges).toEqual([]);
  });

  it("creates one cross-site edge from reciprocal remote links", () => {
    const pay3 = issue("PAY-3");
    const core10 = issue("CORE-10");
    const g = buildGraph({
      sites: [A, B],
      data: [
        data("b", [pay3], { "PAY-3": [remote(1, "blocks", "https://a.atlassian.net/browse/CORE-10")] }),
        data("a", [core10], { "CORE-10": [remote(2, "is blocked by", "https://b.atlassian.net/browse/PAY-3")] }),
      ],
    });
    expect(g.edges).toHaveLength(1);
    expect(g.edges[0]).toMatchObject({ source: "b:PAY-3", target: "a:CORE-10", kind: "blocks", crossSite: true });
    expect(g.nodes.every((n) => !n.ghost)).toBe(true);
  });

  it("falls back to relates to for unknown relationships", () => {
    const g = buildGraph({
      sites: [A, B],
      data: [
        data("a", [issue("A-1")], { "A-1": [remote(1, "discussed with", "https://b.atlassian.net/browse/B-1")] }),
        data("b", [issue("B-1")]),
      ],
    });
    expect(g.edges[0]).toMatchObject({ kind: "relates", linkType: "relates to", crossSite: true });
  });

  it("makes a ghost for a configured site that isn't loaded (e.g. disabled)", () => {
    const legacy = site("legacy", false);
    const g = buildGraph({
      sites: [A, legacy],
      data: [data("a", [issue("WEB-2")], { "WEB-2": [remote(1, "is blocked by", "https://legacy.atlassian.net/browse/LEG-4")] })],
    });
    const ghost = defined(
      g.nodes.find((n) => n.uid === "legacy:LEG-4"),
      "node",
    );
    expect(ghost).toMatchObject({ ghost: true, siteLabel: "LEGACY", statusCategory: "unknown" });
    expect(g.edges[0]).toMatchObject({ source: "legacy:LEG-4", target: "a:WEB-2", crossSite: true });
  });

  it("makes a host-labelled ghost for an unconfigured Jira site and ignores non-Jira URLs", () => {
    const g = buildGraph({
      sites: [A],
      data: [
        data("a", [issue("A-1")], {
          "A-1": [
            remote(1, "is blocked by", "https://other.atlassian.net/browse/EXT-9"),
            remote(2, "mentioned in", "https://github.com/org/repo/pull/1"),
          ],
        }),
      ],
    });
    expect(g.nodes.map((n) => n.uid).sort()).toEqual(["a:A-1", "other.atlassian.net:EXT-9"]);
    expect(
      defined(
        g.nodes.find((n) => n.ghost),
        "node",
      ),
    ).toMatchObject({ siteLabel: "other.atlassian.net", url: "https://other.atlassian.net/browse/EXT-9" });
    expect(g.edges).toHaveLength(1);
  });

  it("links Jira tickets to issues and pull requests on a configured GitHub site", () => {
    const GH: SiteConfig = {
      ...site("gh"),
      kind: "github",
      label: "GitHub",
      baseUrl: "https://github.com",
      auth: { type: "githubToken", secretRef: "T" },
    };
    const g = buildGraph({
      sites: [A, GH],
      data: [data("a", [issue("A-1")], { "A-1": [remote(1, "is blocked by", "https://github.com/acme/web/pull/42", "PR #42")] })],
    });
    const pr = defined(
      g.nodes.find((n) => n.uid === "gh:acme/web#42"),
      "node",
    );
    expect(pr).toMatchObject({ ghost: true, siteKind: "github", summary: "PR #42", url: "https://github.com/acme/web/issues/42" });
    expect(g.edges).toMatchObject([{ source: "gh:acme/web#42", target: "a:A-1", kind: "blocks", crossSite: true }]);
    expect(g.nodes.find((n) => n.uid === "a:A-1")?.siteKind).toBeUndefined();
  });

  it("matchRemoteUrl resolves GitHub issue and pull request pages only on GitHub sites", () => {
    const GH = { id: "gh", kind: "github" as const, baseUrl: "https://github.com" };
    expect(matchRemoteUrl("https://github.com/acme/web/issues/7", [A, GH])).toEqual({ kind: "site", siteId: "gh", key: "acme/web#7" });
    expect(matchRemoteUrl("https://GitHub.com/acme/web/pull/42/", [GH])).toEqual({ kind: "site", siteId: "gh", key: "acme/web#42" });
    expect(matchRemoteUrl("https://github.com/acme/web/blob/main/README.md", [GH])).toBeNull();
    expect(matchRemoteUrl("https://github.com/browse/CORE-1", [GH])).toBeNull();
    expect(matchRemoteUrl("https://ghe.example.com/acme/web/issues/7", [GH])).toBeNull();
  });

  it("matchRemoteUrl is case-insensitive on host and tolerant of a trailing slash", () => {
    expect(matchRemoteUrl("https://A.atlassian.net/browse/core-10/", [A])).toEqual({ kind: "site", siteId: "a", key: "CORE-10" });
    expect(matchRemoteUrl("https://a.atlassian.net/wiki/spaces/X", [A])).toBeNull();
    expect(matchRemoteUrl("not a url", [A])).toBeNull();
  });

  it("resolveRelationship handles inward phrasing", () => {
    expect(resolveRelationship("Is Blocked By", [])).toMatchObject({ kind: "blocks", inward: true });
    expect(resolveRelationship("is cloned by", [])).toMatchObject({ kind: "duplicates", linkType: "clones", inward: true });
    expect(resolveRelationship(undefined, [])).toMatchObject({ kind: "relates" });
  });
});

describe("ghosts", () => {
  it("uses the status embedded in issuelinks for out-of-scope native links", () => {
    const ops = issue("OPS-3", "indeterminate");
    const web = issue("WEB-2");
    link("5", BLOCKS, ops, web);
    const g = buildGraph({ sites: [A], data: [data("a", [web])] });
    expect(g.nodes.find((n) => n.uid === "a:OPS-3")).toMatchObject({ ghost: true, statusCategory: "inprogress" });
  });

  const withPriority = (key: string, id: string, name: string, iconUrl?: string): RawIssue => {
    const i = issue(key);
    return { ...i, fields: { ...i.fields, priority: { id, name, iconUrl } } };
  };

  it("reads priority from loaded issues and from the issue embedded in a link (ghosts), ranked in the site's order", () => {
    const [loaded, outside] = [withPriority("P-1", "2", "High", "https://a.example/high.svg"), withPriority("P-2", "5", "Lowest")];
    link("1", BLOCKS, loaded, outside, { out: true, in: false });
    const priorities = [
      { id: "1", name: "Highest" },
      { id: "2", name: "High" },
      { id: "5", name: "Lowest" },
    ];
    const g = buildGraph({ sites: [A], data: [{ ...data("a", [loaded]), priorities }] });
    expect(g.nodes.map((n) => [n.key, n.ghost, n.priority])).toEqual([
      ["P-1", false, { name: "High", iconUrl: "https://a.example/high.svg", rank: 1 }],
      ["P-2", true, { name: "Lowest", iconUrl: undefined, rank: 2 }],
    ]);
  });

  it("skips malformed entries in the site's priority list instead of failing the graph", () => {
    const priorities: unknown[] = [null, { id: "2", name: "High" }];
    const g = buildGraph({
      sites: [A],
      data: [{ ...data("a", [withPriority("P-1", "2", "High")]), priorities: priorities as RawPriority[] }],
    });
    expect(g.nodes[0]?.priority?.rank).toBe(1);
  });

  it("leaves the rank unknown when the site's priority list didn't load", () => {
    const g = buildGraph({ sites: [A], data: [data("a", [withPriority("P-1", "2", "High")])] });
    expect(g.nodes[0]?.priority?.rank).toBeUndefined();
  });

  it("keeps only https and inline image icons", () => {
    const icons = ["http://a.example/p.svg", "javascript:alert(1)", "data:image/svg+xml,%3Csvg/%3E", "HTTPS://a.example/p.svg"];
    const g = buildGraph({
      sites: [A],
      data: [
        data(
          "a",
          icons.map((url, i) => withPriority(`P-${i}`, "1", "High", url)),
        ),
      ],
    });
    expect(g.nodes.map((n) => n.priority?.iconUrl)).toEqual([undefined, undefined, icons[2], icons[3]]);
  });

  it("leaves priority unset when Jira sends none, or a malformed one", () => {
    const i = issue("P-3");
    const raw: unknown = { name: 3 };
    const g = buildGraph({
      sites: [A],
      data: [data("a", [i, { ...issue("P-4"), fields: { ...issue("P-4").fields, priority: raw as RawIssue["fields"]["priority"] } }])],
    });
    expect(g.nodes.map((n) => n.priority)).toEqual([undefined, undefined]);
  });

  it("treats a blank priority name as none, and trims the spaces around a real one", () => {
    const named = (key: string, name: string): RawIssue => ({ ...issue(key), fields: { ...issue(key).fields, priority: { name } } });
    const g = buildGraph({ sites: [A], data: [data("a", [named("P-5", "   "), named("P-6", " High ")])] });
    expect(g.nodes.map((n) => n.priority?.name)).toEqual([undefined, "High"]);
  });

  it("prefers the loaded issue over a ghost reference", () => {
    const x = issue("X-1");
    const y = issue("X-2");
    link("1", BLOCKS, x, y);
    const g = buildGraph({ sites: [A], data: [data("a", [x, y])] });
    expect(g.nodes.filter((n) => n.ghost)).toEqual([]);
  });
});

describe("partial Jira data", () => {
  // Jira JSON reaches buildGraph unvalidated; restricted or partially returned issues can omit these.
  const withoutStatusAndType = (key: string): RawIssue => {
    const loaded = issue(key);
    const { status: _status, issuetype: _type, ...fields } = loaded.fields;
    return { ...loaded, fields };
  };

  it("falls back when Jira omits status or issue type, on loaded and linked (ghost) issues", () => {
    const [loaded, outside] = [withoutStatusAndType("CORE-1"), withoutStatusAndType("CORE-2")];
    link("1", BLOCKS, loaded, outside, { out: true, in: false });
    const g = buildGraph({ sites: [A], data: [data("a", [loaded])] });
    for (const [key, ghost] of [
      ["CORE-1", false],
      ["CORE-2", true],
    ] as const) {
      const n = defined(
        g.nodes.find((x) => x.key === key),
        key,
      );
      expect([n.ghost, n.issueType, n.statusName, n.statusCategory], key).toEqual([ghost, "Issue", "Unknown", "unknown"]);
    }
  });

  it("treats a status without a category as unknown instead of failing the whole graph", () => {
    const loaded = issue("CORE-1");
    const g = buildGraph({ sites: [A], data: [data("a", [{ ...loaded, fields: { ...loaded.fields, status: { name: "Open" } } }])] });
    const n = defined(
      g.nodes.find((x) => x.key === "CORE-1"),
      "CORE-1",
    );
    expect([n.statusName, n.statusCategory]).toEqual(["Open", "unknown"]);
  });
});

describe("parents", () => {
  const under = (child: RawIssue, parentKey: string): RawIssue => {
    child.fields.parent = { id: parentKey, key: parentKey, fields: { summary: parentKey } };
    return child;
  };
  const node = (g: ReturnType<typeof buildGraph>, uid: string): ReturnType<typeof buildGraph>["nodes"][number] =>
    defined(
      g.nodes.find((n) => n.uid === uid),
      uid,
    );

  it("records each issue's direct parent, loaded or not, and none for an issue without one or a ghost", () => {
    const [story, sub, orphan, loose] = [
      issue("CORE-1"),
      under(issue("CORE-2"), "CORE-1"),
      under(issue("CORE-3"), "CORE-99"),
      issue("CORE-4"),
    ];
    link("1", BLOCKS, loose, issue("CORE-50"), { out: true, in: false });
    const g = buildGraph({ sites: [A], data: [data("a", [story, sub, orphan, loose])] });
    expect(node(g, "a:CORE-2").parentUid).toBe("a:CORE-1");
    expect(node(g, "a:CORE-3").parentUid).toBe("a:CORE-99");
    expect(node(g, "a:CORE-1").parentUid).toBeUndefined();
    expect(node(g, "a:CORE-50")).toMatchObject({ ghost: true });
    expect(node(g, "a:CORE-50").parentUid).toBeUndefined();
  });

  it("doesn't count the legacy Epic Link as a parent", () => {
    const linked = issue("CORE-2");
    linked.fields.customfield_10014 = "CORE-1";
    const g = buildGraph({ sites: [A], data: [data("a", [issue("CORE-1"), linked])] });
    expect(node(g, "a:CORE-2").parentUid).toBeUndefined();
  });

  it("resolves a parent named by a renamed repo's old key to the ticket loaded under the new one", () => {
    const GH: SiteConfig = { ...site("gh"), kind: "github", baseUrl: "https://github.com", auth: { type: "githubToken", secretRef: "T" } };
    const parent: RawIssue = { ...issue("acme/new#1"), aliases: ["acme/old#1"] };
    const g = buildGraph({ sites: [GH], data: [data("gh", [parent, under(issue("acme/new#2"), "acme/old#1")])] });
    expect(node(g, "gh:acme/new#2").parentUid).toBe("gh:acme/new#1");
  });
});

describe("GitHub tickets", () => {
  it("carries the incomplete-links flag onto the node", () => {
    const GH: SiteConfig = { ...site("gh"), kind: "github", baseUrl: "https://github.com", auth: { type: "githubToken", secretRef: "T" } };
    const busy = { ...issue("acme/web#1"), linksIncomplete: true };
    const g = buildGraph({ sites: [GH], data: [data("gh", [busy, issue("acme/web#2")])] });
    expect(g.nodes.find((n) => n.key === "acme/web#1")?.linksIncomplete).toBe(true);
    expect(g.nodes.find((n) => n.key === "acme/web#2")?.linksIncomplete).toBeUndefined();
  });
});

describe("several sites on one address", () => {
  const gh = (id: string, baseJql: string): SiteConfig => ({
    ...site(id),
    kind: "github",
    baseUrl: "https://github.com",
    auth: { type: "githubToken", secretRef: "T" },
    baseJql,
  });
  const WORK = gh("work", "org:acme");
  const HEDGE = gh("hedge", "org:hedge-lang");

  it("matchRemoteUrl picks the site whose filter covers the ticket", () => {
    expect(matchRemoteUrl("https://github.com/hedge-lang/hedge/issues/7", [WORK, HEDGE])).toEqual({
      kind: "site",
      siteId: "hedge",
      key: "hedge-lang/hedge#7",
    });
    expect(matchRemoteUrl("https://github.com/acme/web/pull/1", [WORK, HEDGE])).toMatchObject({ siteId: "work" });
  });

  it("joins a link outside one site's filter to the site that covers it, once", () => {
    const web = issue("acme/web#1");
    const hedge = issue("hedge-lang/hedge#7");
    link("acme/web#1>hedge-lang/hedge#7", BLOCKS, web, hedge); // GitHub reports it on both tickets
    const g = buildGraph({ sites: [WORK, HEDGE], data: [data("work", [web]), data("hedge", [hedge])] });
    expect(g.nodes.map((n) => n.uid).sort()).toEqual(["hedge:hedge-lang/hedge#7", "work:acme/web#1"]);
    expect(g.edges).toMatchObject([{ source: "work:acme/web#1", target: "hedge:hedge-lang/hedge#7", crossSite: true }]);
  });

  it("finds a parent on the site that covers it, as a link would", () => {
    const parent = issue("hedge-lang/hedge#7");
    const child = issue("acme/web#1");
    child.fields.parent = { id: parent.key, key: parent.key, fields: { summary: parent.fields.summary } };
    const g = buildGraph({ sites: [WORK, HEDGE], data: [data("work", [child]), data("hedge", [parent])] });
    expect(g.nodes.find((n) => n.key === "acme/web#1")?.parentUid).toBe("hedge:hedge-lang/hedge#7");
  });

  it("draws a Jira link seen from two project sites on one instance once", () => {
    const CORE: SiteConfig = { ...A, id: "core", baseJql: "project = CORE" };
    const WEB: SiteConfig = { ...A, id: "web", baseJql: "project = WEB" };
    const c1 = issue("CORE-1");
    const w2 = issue("WEB-2");
    link("10", BLOCKS, c1, w2);
    const g = buildGraph({ sites: [CORE, WEB], data: [data("core", [c1]), data("web", [w2])] });
    expect(g.nodes.map((n) => n.uid).sort()).toEqual(["core:CORE-1", "web:WEB-2"]);
    expect(g.edges).toMatchObject([{ source: "core:CORE-1", target: "web:WEB-2", crossSite: true }]);
  });

  it("keeps each overlapping site's own copy of a link, so a blocked copy stays blocked", () => {
    const ONE: SiteConfig = { ...A, id: "one", baseJql: "project = CORE" };
    const TWO: SiteConfig = { ...A, id: "two", baseJql: "labels = x" }; // overlaps ONE
    const copy = (): RawIssue[] => {
      const c1 = issue("CORE-1");
      const c2 = issue("CORE-2");
      link("10", BLOCKS, c1, c2);
      return [c1, c2];
    };
    const g = buildGraph({ sites: [ONE, TWO], data: [data("one", copy()), data("two", copy())] });
    expect(g.edges.map((e) => `${e.source}>${e.target}`).sort()).toEqual(["one:CORE-1>one:CORE-2", "two:CORE-1>two:CORE-2"]);
  });

  it("keeps a URL link on the site it came from when that site covers the ticket", () => {
    const ALL: SiteConfig = { ...A, id: "all" };
    const CORE: SiteConfig = { ...A, id: "core", baseJql: "project = CORE" };
    const url = "https://a.atlassian.net/browse/CORE-1";
    expect(matchRemoteUrl(url, [ALL, CORE], ALL)).toMatchObject({ siteId: "all" });
    expect(matchRemoteUrl(url, [ALL, CORE])).toMatchObject({ siteId: "core" });
    // From another address, the URL still goes to the site that covers it best.
    expect(matchRemoteUrl(url, [ALL, CORE], site("b"))).toMatchObject({ siteId: "core" });

    const g = buildGraph({
      sites: [ALL, CORE],
      data: [data("all", [issue("WEB-1"), issue("CORE-1")], { "WEB-1": [remote(1, "blocks", url)] })],
    });
    expect(g.nodes.map((n) => n.uid).sort()).toEqual(["all:CORE-1", "all:WEB-1"]);
    expect(g.edges).toMatchObject([{ source: "all:WEB-1", target: "all:CORE-1" }]);
  });

  it("resolves a renamed repo's old key on the site that loaded the ticket, not a sibling covering the old owner", () => {
    const OLD = gh("old", "org:old-org");
    const renamed = { ...issue("hedge-lang/x#1"), aliases: ["old-org/x#1"] };
    const other = issue("hedge-lang/x#2");
    const asOld = { ...renamed, key: "old-org/x#1" };
    link("self", RELATES, renamed, asOld, { out: true, in: false }); // a link to its own old key
    link("via-old", BLOCKS, other, asOld, { out: true, in: false });
    const g = buildGraph({ sites: [HEDGE, OLD], data: [data("hedge", [renamed, other])] });
    expect(g.nodes.map((n) => n.uid).sort()).toEqual(["hedge:hedge-lang/x#1", "hedge:hedge-lang/x#2"]);
    expect(g.edges).toMatchObject([{ source: "hedge:hedge-lang/x#2", target: "hedge:hedge-lang/x#1", crossSite: false }]);
  });

  it("joins a link by a renamed repo's old URL to the ticket a sibling site loaded under the new name", () => {
    const OLD = gh("old", "org:old-org");
    const renamed = { ...issue("hedge-lang/x#1"), aliases: ["old-org/x#1"] };
    const g = buildGraph({
      sites: [A, OLD, HEDGE],
      data: [
        data("a", [issue("A-1")], { "A-1": [remote(1, "relates to", "https://github.com/old-org/x/issues/1")] }),
        data("hedge", [renamed]),
      ],
    });
    expect(g.nodes.map((n) => n.uid).sort()).toEqual(["a:A-1", "hedge:hedge-lang/x#1"]);
    expect(g.edges).toMatchObject([{ source: "a:A-1", target: "hedge:hedge-lang/x#1" }]);
  });

  it("adds no placeholder for a native link to a renamed repo's old key that a sibling site loaded", () => {
    const OLD = gh("old", "org:old-org");
    const WEB = gh("web", "org:web-org");
    const renamed = { ...issue("hedge-lang/x#1"), aliases: ["old-org/x#1"] };
    const from = issue("web-org/y#1");
    link("by-old", BLOCKS, from, { ...renamed, key: "old-org/x#1" }, { out: true, in: false });
    const g = buildGraph({ sites: [WEB, OLD, HEDGE], data: [data("web", [from]), data("hedge", [renamed])] });
    expect(g.nodes.map((n) => n.uid).sort()).toEqual(["hedge:hedge-lang/x#1", "web:web-org/y#1"]);
    expect(g.edges).toMatchObject([{ source: "web:web-org/y#1", target: "hedge:hedge-lang/x#1" }]);
  });

  it("joins an old-URL link to the routed site's own copy of the renamed ticket, not a sibling's", () => {
    const WORK = gh("work", "org:acme");
    const ALL = gh("all", "");
    const g = buildGraph({
      sites: [A, WORK, ALL],
      data: [
        data("a", [issue("A-1")], { "A-1": [remote(1, "relates to", "https://github.com/acme/old/issues/1")] }),
        data("work", [issue("acme/new#1")]),
        data("all", [{ ...issue("acme/new#1"), aliases: ["acme/old#1"] }]),
      ],
    });
    expect(g.nodes.map((n) => n.uid).sort()).toEqual(["a:A-1", "all:acme/new#1", "work:acme/new#1"]);
    expect(g.edges).toMatchObject([{ source: "a:A-1", target: "work:acme/new#1" }]);
  });

  it("keeps a lone site's Jira edge ids as they were", () => {
    const c1 = issue("CORE-1");
    const c2 = issue("CORE-2");
    link("10", BLOCKS, c1, c2);
    expect(buildGraph({ sites: [A, B], data: [data("a", [c1, c2])] }).edges.map((e) => e.id)).toEqual(["a:link:10"]);
  });
});
