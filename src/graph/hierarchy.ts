// Parent/child structure (GitHub sub-issues, Jira children) over the issues in view.
import type { GraphNode } from "./types";

type Parented = Pick<GraphNode, "uid" | "parentUid">;

/** Each parent's direct children among `nodes`, in `nodes` order; parents not among `nodes` are left out. */
export function childrenByParent(nodes: readonly Parented[]): Map<string, string[]> {
  const present = new Set(nodes.map((n) => n.uid));
  const out = new Map<string, string[]>();
  for (const n of nodes) {
    const p = n.parentUid;
    if (!p || p === n.uid || !present.has(p)) continue;
    out.set(p, [...(out.get(p) ?? []), n.uid]);
  }
  return out;
}

/** Every descendant of `uid`, depth first (each child before its own children); a cycle stops where it repeats. */
export function descendantsOf(uid: string, children: ReadonlyMap<string, readonly string[]>): string[] {
  const out: string[] = [];
  const seen = new Set([uid]);
  const visit = (u: string): void => {
    for (const c of children.get(u) ?? []) {
      if (seen.has(c)) continue;
      seen.add(c);
      out.push(c);
      visit(c);
    }
  };
  visit(uid);
  return out;
}

/** `uid`'s ancestors among `parentOf`, nearest first; a cycle stops where it repeats. */
export function ancestorsOf(uid: string, parentOf: (uid: string) => string | undefined): string[] {
  const out: string[] = [];
  const seen = new Set([uid]);
  for (let p = parentOf(uid); p !== undefined && !seen.has(p); p = parentOf(p)) {
    seen.add(p);
    out.push(p);
  }
  return out;
}

/**
 * Every issue hidden inside a collapsed parent -> the outermost collapsed ancestor it folds into.
 * Issues not inside one are left out (a collapsed parent itself stays shown unless an ancestor of it
 * is collapsed too).
 */
export function outermostFolded(nodes: readonly Parented[], collapsed: ReadonlySet<string>): Map<string, string> {
  const out = new Map<string, string>();
  if (collapsed.size === 0) return out;
  const present = new Map(nodes.map((n) => [n.uid, n]));
  const parentOf = (u: string): string | undefined => {
    const p = present.get(u)?.parentUid;
    return p && present.has(p) ? p : undefined;
  };
  for (const n of nodes) {
    const folded = ancestorsOf(n.uid, parentOf).filter((a) => collapsed.has(a));
    if (folded.length) out.set(n.uid, folded[folded.length - 1]);
  }
  return out;
}
