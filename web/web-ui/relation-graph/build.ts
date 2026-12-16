import type {
  FocusedGraph,
  FocusedGraphEdge,
  FocusedGraphInput,
  FocusedGraphNode,
  FocusedGraphNodeRole,
} from "./schema.js";

const roleOrder: Record<FocusedGraphNodeRole, number> = { root: 0, mutual: 1, incoming: 2, outgoing: 3 };

function compareNodes(left: FocusedGraphNode, right: FocusedGraphNode) {
  return roleOrder[left.role] - roleOrder[right.role] ||
    left.label.localeCompare(right.label) || left.id.localeCompare(right.id);
}

function labelOrId(label: string, id: string) {
  return label.trim() || id;
}

/** Builds a graph only from the supplied neighborhood and never mutates the input. */
export function buildFocusedGraph(input: FocusedGraphInput): FocusedGraph {
  const peers = new Map<string, { label: string; incoming: number; outgoing: number }>();
  for (const peer of input.outgoing) {
    const entry = peers.get(peer.id) ?? { label: labelOrId(peer.label, peer.id), incoming: 0, outgoing: 0 };
    entry.outgoing += peer.count;
    peers.set(peer.id, entry);
  }
  for (const peer of input.incoming) {
    const entry = peers.get(peer.id) ?? { label: labelOrId(peer.label, peer.id), incoming: 0, outgoing: 0 };
    entry.incoming += peer.count;
    peers.set(peer.id, entry);
  }
  const root: FocusedGraphNode = {
    id: input.focus.id,
    label: labelOrId(input.focus.label, input.focus.id),
    role: "root",
    incomingCount: input.incoming.reduce((total, peer) => total + peer.count, 0),
    outgoingCount: input.outgoing.reduce((total, peer) => total + peer.count, 0),
  };
  const nodes = [root, ...Array.from(peers, ([id, peer]) => ({
    id,
    label: peer.label,
    role: peer.incoming > 0 && peer.outgoing > 0 ? "mutual" as const
      : peer.incoming > 0 ? "incoming" as const : "outgoing" as const,
    incomingCount: peer.incoming,
    outgoingCount: peer.outgoing,
  }))].sort(compareNodes);
  const edges: FocusedGraphEdge[] = [
    ...input.outgoing.map(peer => ({
      id: "outgoing:" + peer.id, from: input.focus.id, to: peer.id,
      direction: "outgoing" as const, count: peer.count,
    })),
    ...input.incoming.map(peer => ({
      id: "incoming:" + peer.id, from: peer.id, to: input.focus.id,
      direction: "incoming" as const, count: peer.count,
    })),
  ].sort((left, right) => left.id.localeCompare(right.id));
  return { nodes, edges };
}
