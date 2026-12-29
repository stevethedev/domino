import { describe, expect, it } from "vitest";
import { ancestorsOf, childrenByParent, descendantsOf, outermostFolded, unfoldedToShow } from "../hierarchy";

const n = (uid: string, parentUid?: string): { uid: string; parentUid?: string } => ({ uid, ...(parentUid ? { parentUid } : {}) });
// p > (c1 > g), c2; x's parent isn't loaded.
const nodes = [n("p"), n("c1", "p"), n("c2", "p"), n("g", "c1"), n("x", "gone")];

describe("childrenByParent", () => {
  it("lists each loaded parent's direct children, leaving out parents that aren't loaded", () => {
    expect(childrenByParent(nodes)).toEqual(
      new Map([
        ["p", ["c1", "c2"]],
        ["c1", ["g"]],
      ]),
    );
  });

  it("breaks a parent cycle at its first uid, which becomes a root", () => {
    expect(childrenByParent([n("b", "a"), n("a", "b"), n("c", "b")])).toEqual(
      new Map([
        ["a", ["b"]],
        ["b", ["c"]],
      ]),
    );
  });

  it("ignores an issue that names itself as its parent", () => {
    expect(childrenByParent([n("a", "a")]).size).toBe(0);
  });
});

describe("descendantsOf", () => {
  it("lists descendants at any depth, each child before its own", () => {
    expect(descendantsOf("p", childrenByParent(nodes))).toEqual(["c1", "g", "c2"]);
    expect(descendantsOf("g", childrenByParent(nodes))).toEqual([]);
  });

  it("stops at a parent cycle", () => {
    const cyc = childrenByParent([n("a", "b"), n("b", "a")]);
    expect(descendantsOf("a", cyc)).toEqual(["b"]);
  });
});

describe("ancestorsOf", () => {
  const parentOf = (u: string): string | undefined => nodes.find((x) => x.uid === u)?.parentUid;
  it("walks up nearest first, through parents that aren't loaded too", () => {
    expect(ancestorsOf("g", parentOf)).toEqual(["c1", "p"]);
    expect(ancestorsOf("x", parentOf)).toEqual(["gone"]);
  });

  it("stops at a parent cycle", () => {
    const cyc = new Map([
      ["a", "b"],
      ["b", "a"],
    ]);
    expect(ancestorsOf("a", (u) => cyc.get(u))).toEqual(["b"]);
  });
});

describe("outermostFolded", () => {
  it("maps every issue inside a collapsed parent to the outermost collapsed one, leaving the parents shown", () => {
    expect(outermostFolded(nodes, new Set(["p", "c1"]))).toEqual(
      new Map([
        ["c1", "p"],
        ["c2", "p"],
        ["g", "p"],
      ]),
    );
    expect(outermostFolded(nodes, new Set(["c1"]))).toEqual(new Map([["g", "c1"]]));
  });

  it("keeps one card of a parent cycle when every parent in it is collapsed: the cycle breaks at its first uid", () => {
    const cyc = [n("a", "b"), n("b", "a"), n("k", "b")];
    expect(outermostFolded(cyc, new Set(["a", "b"]))).toEqual(
      new Map([
        ["b", "a"],
        ["k", "a"],
      ]),
    );
  });

  it("folds nothing for a parent that isn't loaded", () => {
    expect(outermostFolded(nodes, new Set(["gone"])).size).toBe(0);
  });
});

describe("unfoldedToShow", () => {
  const parentOf = (u: string): string | undefined => nodes.find((x) => x.uid === u)?.parentUid;
  it("drops every collapsed parent hiding the issue, at any depth, keeping the other folds", () => {
    expect(unfoldedToShow("g", new Set(["p", "c1", "other"]), parentOf)).toEqual(new Set(["other"]));
  });

  it("is null when no collapsed parent hides it", () => {
    expect(unfoldedToShow("g", new Set(["c2"]), parentOf)).toBeNull();
    expect(unfoldedToShow("p", new Set(["p"]), parentOf)).toBeNull();
  });
});
