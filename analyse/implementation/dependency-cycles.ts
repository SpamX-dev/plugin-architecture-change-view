import type { CycleStep, RelationEdge } from "../../framework/module-relations/types.js";

function step(edge: RelationEdge): CycleStep {
  const symbol = edge.symbols.find(s => s.id.endsWith("/")) ?? edge.symbols[0];
  return { from: edge.from, to: edge.to, use: symbol.uses[0] };
}

function cycleKey(cycle: readonly CycleStep[]) {
  return cycle.map(entry => entry.from + "\u0000" + entry.to).join("\u0001");
}

function compareCycles(left: readonly CycleStep[], right: readonly CycleStep[]) {
  return left[0].to.localeCompare(right[0].to) ||
    left.length - right.length ||
    left.map(entry => entry.to).join("\u0000").localeCompare(right.map(entry => entry.to).join("\u0000"));
}

/** One shortest closed path through each participating outgoing dependency of the selected module. */
export function dependencyCycles(edges: RelationEdge[], owner: string): CycleStep[][] {
  const incoming = new Map<string, RelationEdge[]>();
  const outgoing: RelationEdge[] = [];
  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    if (edge.from === owner) outgoing.push(edge);
    const list = incoming.get(edge.to);
    if (list) list.push(edge);
    else incoming.set(edge.to, [edge]);
  }

  // A reverse breadth-first search gives every reachable module one next hop back to the owner.
  const next = new Map<string, RelationEdge>();
  const queue = [owner];
  for (let i = 0; i < queue.length; i++) {
    const predecessors = incoming.get(queue[i]) ?? [];
    predecessors.sort((a, b) => a.from.localeCompare(b.from));
    for (const edge of predecessors) {
      if (edge.from === owner || next.has(edge.from)) continue;
      next.set(edge.from, edge);
      queue.push(edge.from);
    }
  }
  const cycles: CycleStep[][] = [];
  for (const first of outgoing.sort((a, b) => a.to.localeCompare(b.to))) {
    if (!next.has(first.to)) continue;
    const cycle: CycleStep[] = [];
    let edge = first;
    for (;;) {
      cycle.push(step(edge));
      if (edge.to === owner) break;
      edge = next.get(edge.to)!;
    }
    cycles.push(cycle);
  }
  return cycles;
}

/**
 * All simple closed paths through the selected module, up to the supplied limit.
 * The result is deterministic and includes the shortest path returned for each outgoing dependency.
 */
export function allDependencyCycles(edges: RelationEdge[], owner: string, limit = 256): CycleStep[][] {
  const outgoing = new Map<string, RelationEdge[]>();
  const predecessors = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    const list = outgoing.get(edge.from);
    if (list) list.push(edge);
    else outgoing.set(edge.from, [edge]);
    const reverse = predecessors.get(edge.to);
    if (reverse) reverse.push(edge.from);
    else predecessors.set(edge.to, [edge.from]);
  }
  for (const list of outgoing.values()) list.sort((left, right) => left.to.localeCompare(right.to));

  // Only nodes with a path back to the owner can close a cycle through it.
  const canReachOwner = new Set([owner]);
  const queue = [owner];
  for (let index = 0; index < queue.length; index++) {
    for (const previous of predecessors.get(queue[index]) ?? []) {
      if (canReachOwner.has(previous)) continue;
      canReachOwner.add(previous);
      queue.push(previous);
    }
  }

  const cycles: CycleStep[][] = [];
  const cycleKeys = new Set<string>();
  const visited = new Set([owner]);
  const path: RelationEdge[] = [];
  const visit = (node: string) => {
    for (const edge of outgoing.get(node) ?? []) {
      if (cycles.length >= limit) return;
      if (!canReachOwner.has(edge.to)) continue;
      if (edge.to === owner) {
        const cycle = [...path, edge].map(step);
        const key = cycleKey(cycle);
        if (!cycleKeys.has(key)) {
          cycleKeys.add(key);
          cycles.push(cycle);
        }
        continue;
      }
      if (visited.has(edge.to)) continue;
      visited.add(edge.to);
      path.push(edge);
      visit(edge.to);
      path.pop();
      visited.delete(edge.to);
    }
  };
  visit(owner);
  return cycles.sort(compareCycles);
}
