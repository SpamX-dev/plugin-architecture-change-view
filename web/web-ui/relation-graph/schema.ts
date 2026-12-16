export type FocusedGraphNodeRole = "root" | "incoming" | "outgoing" | "mutual";
export type FocusedGraphEdgeDirection = "incoming" | "outgoing";

export interface FocusedGraphPeerInput {
  id: string;
  label: string;
  count: number;
}

/** The graph input contains only the immediate neighborhood of the focus node. */
export interface FocusedGraphInput {
  focus: { id: string; label: string };
  incoming: readonly FocusedGraphPeerInput[];
  outgoing: readonly FocusedGraphPeerInput[];
}

export interface FocusedGraphNode {
  id: string;
  label: string;
  role: FocusedGraphNodeRole;
  incomingCount: number;
  outgoingCount: number;
  /** Immediate hierarchy container that holds this node. */
  container?: string;
}

export interface FocusedGraphEdge {
  id: string;
  from: string;
  to: string;
  direction: FocusedGraphEdgeDirection;
  count: number;
  /** Zero-based cycle indexes that include this directed edge. */
  cycles?: number[];
}

export interface FocusedGraphContainer {
  id: string;
  label: string;
  /** Nearest enclosing hierarchy container. */
  parent?: string;
}

export interface FocusedGraph {
  nodes: FocusedGraphNode[];
  edges: FocusedGraphEdge[];
  containers?: FocusedGraphContainer[];
}
