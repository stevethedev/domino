import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { GraphNode } from "../../graph/types";
import { CompactBody } from "../IssueCard";

const node: GraphNode = {
  uid: "gh:acme/web#31",
  siteId: "gh",
  siteLabel: "GitHub",
  key: "acme/web#31",
  summary: "Parent with sub-issues",
  issueType: "Feature",
  statusName: "In progress",
  statusCategory: "inprogress",
  url: "",
  ghost: false,
};

describe("CompactBody", () => {
  it("keeps a parent's fold control when zoomed out, so it can still be folded by pointer", () => {
    const fold = { subIssues: 2, onFold: (): void => {} };
    const out = renderToStaticMarkup(createElement(CompactBody, { node, statusText: "In progress", badges: [], fold }));
    expect(out).toContain('class="card-fold"');
    expect(out).toContain("⊖ 2");
  });

  it("draws no fold control on an issue without sub-issues", () => {
    const out = renderToStaticMarkup(createElement(CompactBody, { node, statusText: "In progress", badges: [] }));
    expect(out).not.toContain("card-fold");
  });
});
