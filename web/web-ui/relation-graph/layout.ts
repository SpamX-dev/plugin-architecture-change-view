import type {
  FocusedGraph,
  FocusedGraphEdge,
  FocusedGraphNode,
  FocusedGraphNodeRole,
} from "./schema.js";

export const FOCUSED_GRAPH_NODE_WIDTH = 232;
export const FOCUSED_GRAPH_NODE_HEIGHT = 132;

const NODE_GAP = 16;
const GROUP_PADDING = 16;
const CAPTION_SPACE = 40;
const LANE_GAP = 60;
const MUTUAL_GAP = 64;
const WORLD_PADDING = 24;
const MIN_WORLD_WIDTH = 900;
const MIN_WORLD_HEIGHT = 560;
const ROOT_ANCHOR_PADDING = 22;

export interface FocusedGraphBox { x: number; y: number; width: number; height: number }
export interface FocusedGraphNodeLayout extends FocusedGraphNode { box: FocusedGraphBox }
export interface FocusedGraphGroupLayout { role: Exclude<FocusedGraphNodeRole, "root">; box: FocusedGraphBox }
export interface FocusedGraphCyclePath { cycle: number; path: string }
export interface FocusedGraphEdgeLayout extends FocusedGraphEdge {
  path: string;
  weight: number;
  /** One separately routed copy of the arrow for every cycle that uses this edge. */
  cyclePaths?: FocusedGraphCyclePath[];
}
export interface FocusedGraphLayout {
  width: number;
  height: number;
  nodes: FocusedGraphNodeLayout[];
  groups: FocusedGraphGroupLayout[];
  edges: FocusedGraphEdgeLayout[];
}

interface Point { x: number; y: number }

function stackHeight(count: number) {
  return count ? count * FOCUSED_GRAPH_NODE_HEIGHT + (count - 1) * NODE_GAP : 0;
}

function round(value: number) {
  return Math.round(value * 10) / 10;
}

const CYCLE_PATH_GAP = 14;

function curve(from: Point, to: Point, axis: "horizontal" | "vertical", offset = 0) {
  const control = axis === "horizontal"
    ? {
      a: { x: from.x + (to.x - from.x) * 0.5, y: from.y + offset },
      b: { x: to.x - (to.x - from.x) * 0.5, y: to.y + offset },
    }
    : {
      a: { x: from.x + offset, y: from.y + (to.y - from.y) * 0.5 },
      b: { x: to.x + offset, y: to.y - (to.y - from.y) * 0.5 },
    };
  return `M ${round(from.x)} ${round(from.y)} C ${round(control.a.x)} ${round(control.a.y)}, ` +
    `${round(control.b.x)} ${round(control.b.y)}, ${round(to.x)} ${round(to.y)}`;
}

function spread(start: number, span: number, count: number, index: number) {
  return start + span * (index + 1) / (count + 1);
}

/** Builds the fixed-lane layout without reading the DOM, so positions are stable across renders. */
export function layoutFocusedGraph(graph: FocusedGraph): FocusedGraphLayout {
  const root = graph.nodes.find(node => node.role === "root");
  if (!root) return { width: MIN_WORLD_WIDTH, height: MIN_WORLD_HEIGHT, nodes: [], groups: [], edges: [] };
  const sortedNodes = [...graph.nodes].sort((left, right) =>
    (left.role === "root" ? 0 : 1) - (right.role === "root" ? 0 : 1) ||
    left.label.localeCompare(right.label) || left.id.localeCompare(right.id));
  const incoming = sortedNodes.filter(node => node.role === "incoming");
  const outgoing = sortedNodes.filter(node => node.role === "outgoing");
  const mutual = sortedNodes.filter(node => node.role === "mutual");
  const incomingHeight = stackHeight(incoming.length);
  const outgoingHeight = stackHeight(outgoing.length);
  const incomingWidth = incoming.length ? FOCUSED_GRAPH_NODE_WIDTH + 2 * GROUP_PADDING : 0;
  const outgoingWidth = outgoing.length ? FOCUSED_GRAPH_NODE_WIDTH + 2 * GROUP_PADDING : 0;
  const incomingGroupHeight = incoming.length ? CAPTION_SPACE + incomingHeight + GROUP_PADDING : 0;
  const outgoingGroupHeight = outgoing.length ? CAPTION_SPACE + outgoingHeight + GROUP_PADDING : 0;
  const mainHeight = Math.max(FOCUSED_GRAPH_NODE_HEIGHT, incomingGroupHeight, outgoingGroupHeight);
  const rootX = incoming.length ? incomingWidth + LANE_GAP : 0;
  const outgoingX = rootX + FOCUSED_GRAPH_NODE_WIDTH + LANE_GAP;
  const mainWidth = (incoming.length ? incomingWidth + LANE_GAP : 0) + FOCUSED_GRAPH_NODE_WIDTH +
    (outgoing.length ? LANE_GAP + outgoingWidth : 0);
  const rootY = (mainHeight - FOCUSED_GRAPH_NODE_HEIGHT) / 2;
  const incomingY = (mainHeight - incomingGroupHeight) / 2;
  const outgoingY = (mainHeight - outgoingGroupHeight) / 2;
  const nodes = new Map<string, FocusedGraphNodeLayout>();
  nodes.set(root.id, {
    ...root, box: { x: rootX, y: rootY, width: FOCUSED_GRAPH_NODE_WIDTH, height: FOCUSED_GRAPH_NODE_HEIGHT },
  });
  const groups: FocusedGraphGroupLayout[] = [];
  if (incoming.length) {
    groups.push({ role: "incoming", box: { x: 0, y: incomingY, width: incomingWidth, height: incomingGroupHeight } });
    incoming.forEach((node, index) => nodes.set(node.id, {
      ...node, box: {
        x: GROUP_PADDING, y: incomingY + CAPTION_SPACE + index * (FOCUSED_GRAPH_NODE_HEIGHT + NODE_GAP),
        width: FOCUSED_GRAPH_NODE_WIDTH, height: FOCUSED_GRAPH_NODE_HEIGHT,
      },
    }));
  }
  if (outgoing.length) {
    groups.push({ role: "outgoing", box: { x: outgoingX, y: outgoingY, width: outgoingWidth, height: outgoingGroupHeight } });
    outgoing.forEach((node, index) => nodes.set(node.id, {
      ...node, box: {
        x: outgoingX + GROUP_PADDING, y: outgoingY + CAPTION_SPACE + index * (FOCUSED_GRAPH_NODE_HEIGHT + NODE_GAP),
        width: FOCUSED_GRAPH_NODE_WIDTH, height: FOCUSED_GRAPH_NODE_HEIGHT,
      },
    }));
  }
  const mutualContentWidth = mutual.length ? mutual.length * FOCUSED_GRAPH_NODE_WIDTH + (mutual.length - 1) * NODE_GAP : 0;
  const mutualWidth = mutualContentWidth + 2 * GROUP_PADDING;
  const mutualHeight = mutual.length ? CAPTION_SPACE + FOCUSED_GRAPH_NODE_HEIGHT + GROUP_PADDING : 0;
  const mutualX = rootX + FOCUSED_GRAPH_NODE_WIDTH / 2 - mutualWidth / 2;
  const mutualY = -(MUTUAL_GAP + mutualHeight);
  if (mutual.length) {
    groups.push({ role: "mutual", box: { x: mutualX, y: mutualY, width: mutualWidth, height: mutualHeight } });
    mutual.forEach((node, index) => nodes.set(node.id, {
      ...node, box: {
        x: mutualX + GROUP_PADDING + index * (FOCUSED_GRAPH_NODE_WIDTH + NODE_GAP),
        y: mutualY + CAPTION_SPACE,
        width: FOCUSED_GRAPH_NODE_WIDTH, height: FOCUSED_GRAPH_NODE_HEIGHT,
      },
    }));
  }
  const minX = Math.min(0, ...groups.map(group => group.box.x));
  const maxX = Math.max(mainWidth, ...groups.map(group => group.box.x + group.box.width));
  const minY = Math.min(0, ...groups.map(group => group.box.y));
  const maxY = Math.max(mainHeight, ...groups.map(group => group.box.y + group.box.height));
  const contentWidth = maxX - minX;
  const contentHeight = maxY - minY;
  const width = Math.max(MIN_WORLD_WIDTH, contentWidth + 2 * WORLD_PADDING);
  const height = Math.max(MIN_WORLD_HEIGHT, contentHeight + 2 * WORLD_PADDING);
  const shiftX = (width - contentWidth) / 2 - minX;
  const shiftY = (height - contentHeight) / 2 - minY;
  const positioned = Array.from(nodes.values(), node => ({
    ...node, box: { ...node.box, x: node.box.x + shiftX, y: node.box.y + shiftY },
  }));
  const rootLayout = positioned.find(node => node.role === "root")!;
  const byId = new Map(positioned.map(node => [node.id, node]));
  const edgeLayouts: FocusedGraphEdgeLayout[] = [];
  const sideIncoming = graph.edges.filter(edge => edge.direction === "incoming" &&
    byId.get(edge.from)?.role === "incoming" && edge.to === root.id);
  const sideOutgoing = graph.edges.filter(edge => edge.direction === "outgoing" &&
    edge.from === root.id && byId.get(edge.to)?.role === "outgoing");
  const mutualIncoming = graph.edges.filter(edge => edge.direction === "incoming" &&
    byId.get(edge.from)?.role === "mutual" && edge.to === root.id);
  const mutualOutgoing = graph.edges.filter(edge => edge.direction === "outgoing" &&
    edge.from === root.id && byId.get(edge.to)?.role === "mutual");
  const rootLeftStart = rootLayout.box.x;
  const rootRightStart = rootLayout.box.x + rootLayout.box.width;
  const rootAnchorHeight = rootLayout.box.height - 2 * ROOT_ANCHOR_PADDING;
  const rootTopLeftStart = rootLayout.box.x + ROOT_ANCHOR_PADDING;
  const rootTopLeftSpan = rootLayout.box.width / 2 - ROOT_ANCHOR_PADDING * 1.5;
  const rootTopRightStart = rootLayout.box.x + rootLayout.box.width / 2 + ROOT_ANCHOR_PADDING / 2;
  const rootTopRightSpan = rootLayout.box.width / 2 - ROOT_ANCHOR_PADDING * 1.5;
  const route = (edge: FocusedGraphEdge, from: Point, to: Point, axis: "horizontal" | "vertical") => {
    const weight = Math.min(3.6, 1.4 + Math.log2(edge.count + 1) * 0.45);
    const cycles = edge.cycles ?? [];
    if (!cycles.length) {
      edgeLayouts.push({ ...edge, path: curve(from, to, axis), weight });
      return;
    }
    const last = cycles.length - 1;
    edgeLayouts.push({
      ...edge,
      path: curve(from, to, axis),
      weight,
      cyclePaths: cycles.map((cycle, index) => ({
        cycle,
        path: curve(from, to, axis, (index - last / 2) * CYCLE_PATH_GAP),
      })),
    });
  };
  [...sideIncoming].sort((left, right) => (byId.get(left.from)!.box.y - byId.get(right.from)!.box.y) ||
    (byId.get(left.from)!.box.x - byId.get(right.from)!.box.x)).forEach((edge, index) => {
    const source = byId.get(edge.from)!;
    route(edge, { x: source.box.x + source.box.width, y: source.box.y + source.box.height / 2 }, {
      x: rootLeftStart, y: rootLayout.box.y + ROOT_ANCHOR_PADDING +
        spread(0, rootAnchorHeight, sideIncoming.length, index),
    }, "horizontal");
  });
  [...sideOutgoing].sort((left, right) => (byId.get(left.to)!.box.y - byId.get(right.to)!.box.y) ||
    (byId.get(left.to)!.box.x - byId.get(right.to)!.box.x)).forEach((edge, index) => {
    const target = byId.get(edge.to)!;
    route(edge, {
      x: rootRightStart, y: rootLayout.box.y + ROOT_ANCHOR_PADDING +
        spread(0, rootAnchorHeight, sideOutgoing.length, index),
    }, { x: target.box.x, y: target.box.y + target.box.height / 2 }, "horizontal");
  });
  [...mutualIncoming].sort((left, right) => byId.get(left.from)!.box.x - byId.get(right.from)!.box.x).forEach((edge, index) => {
    const source = byId.get(edge.from)!;
    route(edge, { x: source.box.x + source.box.width * 0.35, y: source.box.y + source.box.height }, {
      x: spread(rootTopLeftStart, rootTopLeftSpan, mutualIncoming.length, index), y: rootLayout.box.y,
    }, "vertical");
  });
  [...mutualOutgoing].sort((left, right) => byId.get(left.to)!.box.x - byId.get(right.to)!.box.x).forEach((edge, index) => {
    const target = byId.get(edge.to)!;
    route(edge, {
      x: spread(rootTopRightStart, rootTopRightSpan, mutualOutgoing.length, index), y: rootLayout.box.y,
    }, { x: target.box.x + target.box.width * 0.65, y: target.box.y + target.box.height }, "vertical");
  });
  return {
    width, height, nodes: positioned,
    groups: groups.map(group => ({
      role: group.role, box: { ...group.box, x: group.box.x + shiftX, y: group.box.y + shiftY },
    })),
    edges: edgeLayouts,
  };
}
