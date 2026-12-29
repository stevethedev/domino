import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { GraphNode } from "../../graph/types";
import { RollupBody } from "../IssueCard";

const node: GraphNode = {
  uid: "gh:a-long-organisation-name/a-long-repository-name#123",
  siteId: "gh",
  siteLabel: "GitHub",
  key: "a-long-organisation-name/a-long-repository-name#123",
  summary: "Parent with sub-issues",
  issueType: "Feature",
  statusName: "In progress",
  statusCategory: "inprogress",
  url: "",
  ghost: false,
};

describe("RollupBody", () => {
  it("splits a GitHub key like an ordinary card, so a long repository shortens and the number stays", () => {
    const rollup = { epicUid: node.uid, parent: true as const, members: ["gh:x#1"], memberNodes: [], done: 0, blocked: 0, aging: 0 };
    const out = renderToStaticMarkup(createElement(RollupBody, { node, rollup, compact: false, inCycle: false, highlight: null }));
    expect(out).toContain('<span class="card-key-repo">a-long-organisation-name/a-long-repository-name</span>');
    expect(out).toContain('<span class="card-key-number">#123</span>');
  });
});
