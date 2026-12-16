import type { ModuleRelations, RelationPeer } from "../../../framework/module-relations/types.js";
import { buildFocusedGraph, type FocusedGraph } from "../relation-graph/index.js";

export interface RelationPeerView extends RelationPeer {
  canOpen: boolean;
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
): RelationsView {
  if (!data.ready) return { ready: false };
  const outgoing = data.outgoing.map(peer => ({ ...peer, canOpen: canOpen(peer.directory) }));
  const incoming = data.incoming.map(peer => ({ ...peer, canOpen: canOpen(peer.directory) }));
  const graph = buildFocusedGraph({
    focus: { id: owner, label: ownerTitle },
    outgoing: outgoing.map(peer => ({ id: peer.directory, label: peer.name, count: peer.count })),
    incoming: incoming.map(peer => ({ id: peer.directory, label: peer.name, count: peer.count })),
  });
  return { ready: true, indexed: data.indexed, eligible: data.eligible, outgoing, incoming, graph };
}
