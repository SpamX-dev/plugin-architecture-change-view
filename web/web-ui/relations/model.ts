import type { CycleStep, ModuleRelations, RelationPeer } from "../../../framework/module-relations/types.js";
import { buildFocusedGraph, type FocusedGraph, type FocusedGraphContainer } from "../relation-graph/index.js";

export interface RelationPeerView extends RelationPeer {
  canOpen: boolean;
}

export interface RelationHierarchyModule {
  directory: string;
  label: string;
}

export interface RelationHierarchy {
  modules: readonly RelationHierarchyModule[];
}

export type RelationsView =
  | { ready: false }
  | {
      ready: true;
      indexed: number;
      eligible: number;
      outgoing: RelationPeerView[];
      incoming: RelationPeerView[];
      graph: FocusedGraph;
    };

/** Adds UI facts (whether a module can be opened) without reinterpreting the relation graph. */
export function buildRelationsView(
  data: ModuleRelations,
  owner: string,
  ownerTitle: string,
  canOpen: (directory: string) => boolean,
  cycles: readonly (readonly CycleStep[])[] = [],
  hierarchy?: RelationHierarchy,
): RelationsView {
  if (!data.ready) return { ready: false };
  const outgoing = data.outgoing.map(peer => ({ ...peer, canOpen: canOpen(peer.directory) }));
  const incoming = data.incoming.map(peer => ({ ...peer, canOpen: canOpen(peer.directory) }));
  const graph = buildFocusedGraph({
    focus: { id: owner, label: ownerTitle },
    outgoing: outgoing.map(peer => ({ id: peer.directory, label: peer.name, count: peer.count })),
    incoming: incoming.map(peer => ({ id: peer.directory, label: peer.name, count: peer.count })),
  });
  for (const edge of graph.edges) {
    const memberships = cycles.flatMap((cycle, index) =>
      cycle.some(step => step.from === edge.from && step.to === edge.to) ? [index] : []);
    if (memberships.length) edge.cycles = memberships;
  }
  if (hierarchy) attachHierarchy(graph, ownerTitle, hierarchy);
  return { ready: true, indexed: data.indexed, eligible: data.eligible, outgoing, incoming, graph };
}

function directoryDepth(directory: string) {
  return directory === "." ? 0 : directory.split("/").length;
}

function withinContainer(directory: string, container: string) {
  return directory === container || container === "." || directory.startsWith(container + "/");
}

/** Adds ancestor containers up to the first common module of every displayed node. */
function attachHierarchy(graph: FocusedGraph, ownerTitle: string, hierarchy: RelationHierarchy) {
  const labels = new Map(hierarchy.modules.map(module => [module.directory, module.label]));
  if (!labels.has(".")) labels.set(".", "Корень проекта");
  for (const node of graph.nodes) {
    labels.set(node.id, node.role === "root" ? ownerTitle : node.label);
  }
  const chainOf = (directory: string) => {
    const parts = directory === "." ? [] : directory.split("/");
    const chain = ["."];
    for (let index = 1; index <= parts.length; index++) {
      const ancestor = parts.slice(0, index).join("/");
      if (labels.has(ancestor)) chain.push(ancestor);
    }
    if (!chain.includes(directory)) chain.push(directory);
    return chain;
  };
  const chains = new Map(graph.nodes.map(node => [node.id, chainOf(node.id)]));
  const first = graph.nodes.length ? chains.get(graph.nodes[0].id)! : ["."];
  const common = first.filter(directory =>
    graph.nodes.every(node => chains.get(node.id)!.includes(directory))).at(-1) ?? ".";
  const containerIds = new Set([common]);
  for (const chain of chains.values()) {
    for (const directory of chain.slice(0, -1)) {
      if (withinContainer(directory, common)) containerIds.add(directory);
    }
  }
  const containers: FocusedGraphContainer[] = [];
  for (const id of [...containerIds].sort((left, right) =>
    directoryDepth(left) - directoryDepth(right) || left.localeCompare(right))) {
    const chain = chainOf(id);
    const parent = chain.slice(0, -1).filter(directory => containerIds.has(directory)).at(-1);
    containers.push({ id, label: labels.get(id) ?? id, ...(parent ? { parent } : {}) });
  }
  for (const node of graph.nodes) {
    const owner = [...chains.get(node.id)!].reverse().find(directory => containerIds.has(directory));
    if (owner) node.container = owner;
  }
  graph.containers = containers;
}
