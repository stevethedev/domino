// Parent/child structure (GitHub sub-issues, Jira children) over the issues in view.
import type { GraphNode } from "./types";

type Parented = Pick<GraphNode, "uid" | "parentUid">;

/**
 * Each issue's parent among `nodes` (self-parents and parents not among `nodes` left out), with every
 * parent cycle broken at its first uid, which becomes a root: every helper here sees the same
 * cycle-free hierarchy, so a cycle always keeps one issue at its top.
 */
export function acyclicParents(nodes: readonly Parented[]): Map<string, string> {
  const present = new Set(nodes.map((n) => n.uid));
  const parent = new Map(
    nodes.flatMap((n) => (n.parentUid && n.parentUid !== n.uid && present.has(n.parentUid) ? [[n.uid, n.parentUid] as const] : [])),
  );
  const done = new Set<string>();
  for (const start of [...parent.keys()].sort()) {
    const path: string[] = [];
    let at: string | undefined = start;
    while (at !== undefined && !done.has(at) && !path.includes(at)) {
      path.push(at);
      at = parent.get(at);
    }
    if (at !== undefined && path.includes(at)) {
      const cycle = path.slice(path.indexOf(at));
      parent.delete([...cycle].sort()[0]);
    }
    for (const u of path) done.add(u);
  }
  return parent;
}

/** Each parent's direct children among `nodes`, in `nodes` order (see `acyclicParents`). */
export function childrenByParent(nodes: readonly Parented[]): Map<string, string[]> {
  const parent = acyclicParents(nodes);
  const out = new Map<string, string[]>();
  for (const n of nodes) {
    const p = parent.get(n.uid);
    if (p !== undefined) out.set(p, [...(out.get(p) ?? []), n.uid]);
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
 * Every issue hidden inside a collapsed parent -> the outermost collapsed ancestor it folds into
 * (over `acyclicParents`, so a parent cycle still leaves one issue shown).
 * Issues not inside one are left out (a collapsed parent itself stays shown unless an ancestor of it
 * is collapsed too).
 */
export function outermostFolded(nodes: readonly Parented[], collapsed: ReadonlySet<string>): Map<string, string> {
  const out = new Map<string, string>();
  if (collapsed.size === 0) return out;
  const parent = acyclicParents(nodes);
  for (const n of nodes) {
    const outermost = ancestorsOf(n.uid, (u) => parent.get(u))
      .filter((a) => collapsed.has(a))
      .at(-1);
    if (outermost !== undefined) out.set(n.uid, outermost);
  }
  return out;
}

/**
 * `collapsed` without the parents hiding `uid` (its collapsed ancestors, at any depth), so it's
 * drawn; null when none hide it.
 */
export function unfoldedToShow(
  uid: string,
  collapsed: ReadonlySet<string>,
  parentOf: (uid: string) => string | undefined,
): Set<string> | null {
  const hiding = new Set(ancestorsOf(uid, parentOf).filter((a) => collapsed.has(a)));
  return hiding.size === 0 ? null : new Set([...collapsed].filter((p) => !hiding.has(p)));
}
