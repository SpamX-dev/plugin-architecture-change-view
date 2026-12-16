import {
  layoutFocusedGraph,
  type FocusedGraph,
  type FocusedGraphContainerLayout,
  type FocusedGraphNodeLayout,
  type FocusedGraphNode,
} from "../relation-graph/index.js";
import { cycleColor } from "./cycle-colors.js";
import { places } from "./format.js";
import { el } from "../views/dom.js";
import { moduleStatusIndicators, type ModuleStatusView } from "../module-status/index.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const groupTitles = {
  incoming: "Используют выбранный",
  outgoing: "Использует выбранный",
  mutual: "Связи в обе стороны",
} as const;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2;
const ZOOM_STEP = 0.1;
const containerTones = [
  { background: "#fbf6e3", border: "#e2d49b" },
  { background: "#edf4fb", border: "#c7d9ea" },
  { background: "#f4eef9", border: "#dacbe7" },
  { background: "#fbecec", border: "#e7c4c4" },
  { background: "#edf7ef", border: "#c9dfcf" },
  { background: "#fdf2e6", border: "#e9d2b6" },
] as const;

export interface RelationGraphOptions {
  canOpen?: (directory: string) => boolean;
  statusFor?: (directory: string) => ModuleStatusView | undefined;
  zoom?: number;
  onZoomChange?: (zoom: number) => void;
  /** Renders the parent-container layout with mutual modules split to both sides. */
  withParents?: boolean;
}

let graphSequence = 0;

function svgElement<K extends keyof SVGElementTagNameMap>(tag: K) {
  return document.createElementNS(SVG_NS, tag);
}

function clampZoom(value: number) {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value * 100) / 100));
}

function relationParts(node: FocusedGraphNode) {
  const parts: string[] = [];
  if (node.incomingCount) parts.push("использует выбранный модуль: " + places(node.incomingCount));
  if (node.outgoingCount) parts.push("используется выбранным модулем: " + places(node.outgoingCount));
  return parts;
}

function nodeLabel(node: FocusedGraphNode, statusLabels: string[], canOpen: boolean) {
  const name = node.label === node.id ? node.label : node.label + ", " + node.id;
  const parts = node.role === "root"
    ? ["Выбранный модуль: " + name]
    : [name, ...relationParts(node)];
  parts.push(...statusLabels);
  if (node.role !== "root") parts.push(canOpen ? "Открыть модуль" : "Недоступен в текущем представлении");
  return parts.map(part => part.trim().replace(/\.+$/, "")).filter(Boolean).join(". ") + ".";
}

function nodeMeta(node: FocusedGraphNode, canOpen: boolean) {
  const meta = el("span", "relation-node-meta");
  if (node.role === "root") {
    meta.append(el("span", "", "выбранный модуль"));
    return meta;
  }
  if (node.incomingCount) meta.append(el("span", "", "использует выбранный · " + places(node.incomingCount)));
  if (node.outgoingCount) meta.append(el("span", "", "используется выбранным · " + places(node.outgoingCount)));
  if (!canOpen) meta.append(el("span", "relation-node-unavailable", "недоступен в этом представлении"));
  return meta;
}

function applyBox(element: HTMLElement, box: { x: number; y: number; width: number; height: number }) {
  element.style.left = box.x + "px";
  element.style.top = box.y + "px";
  element.style.width = box.width + "px";
  element.style.height = box.height + "px";
}

function createNodeCard(
  node: FocusedGraphNodeLayout,
  x: number,
  y: number,
  openModule: (directory: string) => void,
  highlight: (directory: string, active: boolean) => void,
  options: RelationGraphOptions,
) {
  const canOpen = node.role === "root" || (options.canOpen?.(node.id) ?? true);
  const interactive = node.role !== "root" && canOpen;
  const card = document.createElement(interactive ? "button" : "div");
  card.className = "relation-graph-node role-" + node.role + (node.role === "root" ? " is-root" : "") +
    (!canOpen ? " is-unavailable" : "");
  card.dataset.role = node.role;
  card.dataset.module = node.id;
  if (node.instanceId) card.dataset.instance = node.instanceId;
  if (node.side) card.dataset.side = node.side;
  if (interactive) {
    card.setAttribute("type", "button");
    card.addEventListener("click", () => openModule(node.id));
    card.addEventListener("pointerenter", () => highlight(node.id, true));
    card.addEventListener("pointerleave", () => highlight(node.id, false));
    card.addEventListener("focus", () => highlight(node.id, true));
    card.addEventListener("blur", () => highlight(node.id, false));
  } else {
    card.setAttribute("role", "group");
  }
  const status = options.statusFor?.(node.id);
  const indicators = status ? moduleStatusIndicators(status) : undefined;
  const label = nodeLabel(node, indicators?.labels ?? [], canOpen);
  card.setAttribute("aria-label", label);
  card.title = label;
  card.style.left = x + "px";
  card.style.top = y + "px";
  card.style.width = node.box.width + "px";
  card.style.height = node.box.height + "px";
  card.append(el("span", "relation-node-name", node.label));
  if (node.id !== node.label) card.append(el("span", "relation-node-path", node.id));
  if (indicators) {
    const row = el("span", "relation-node-status");
    row.append(...indicators.markers);
    for (const badge of row.querySelectorAll<HTMLElement>(".tree-change-badge")) {
      badge.title = badge.dataset.statusLabel ?? badge.title;
    }
    card.append(row);
  }
  card.append(nodeMeta(node, canOpen));
  return card;
}

export function renderRelationsGraph(
  body: HTMLElement,
  graph: FocusedGraph,
  openModule: (directory: string) => void,
  options: RelationGraphOptions = {},
) {
  if (graph.nodes.length <= 1) {
    body.append(el("p", "empty-state", "В проиндексированном коде прямых связей не найдено."));
    return;
  }
  const layout = layoutFocusedGraph(options.withParents ? graph : { ...graph, containers: undefined });
  const hasContainers = Boolean(layout.containers?.length);
  let zoom = clampZoom(options.zoom ?? 1);
  const region = el("section", "relations-graph" + (hasContainers ? " has-containers" : ""));
  region.setAttribute("aria-label", "Граф прямых зависимостей");
  region.dataset.layout = hasContainers ? "parents" : "lanes";
  const bar = el("div", "relations-graph-bar");
  bar.append(el("p", "relations-graph-hint", "Клик по модулю открывает его и перестраивает граф. Ctrl + колесо — масштаб."));
  const controls = el("div", "relation-graph-zoom");
  controls.setAttribute("role", "group");
  controls.setAttribute("aria-label", "Масштаб графа");
  const zoomOut = el("button", "button button-quiet relation-graph-zoom-button", "−");
  zoomOut.type = "button";
  zoomOut.title = "Уменьшить масштаб";
  zoomOut.setAttribute("aria-label", "Уменьшить масштаб");
  const zoomValue = el("output", "relation-graph-zoom-value", "100%");
  zoomValue.setAttribute("aria-label", "Текущий масштаб");
  const zoomIn = el("button", "button button-quiet relation-graph-zoom-button", "+");
  zoomIn.type = "button";
  zoomIn.title = "Увеличить масштаб";
  zoomIn.setAttribute("aria-label", "Увеличить масштаб");
  const fit = el("button", "button button-quiet relation-graph-fit", "Вписать");
  fit.type = "button";
  fit.title = "Вписать граф в область";
  controls.append(zoomOut, zoomValue, zoomIn, fit);
  bar.append(controls);
  region.append(bar);
  const viewport = el("div", "relations-graph-viewport");
  const stage = el("div", "relation-graph-stage");
  stage.style.width = layout.width * zoom + "px";
  stage.style.height = layout.height * zoom + "px";
  const world = el("div", "relation-graph-world");
  world.style.width = layout.width + "px";
  world.style.height = layout.height + "px";
  world.style.transform = "scale(" + zoom + ")";
  const prefix = "relation-graph-" + ++graphSequence;
  const svg = svgElement("svg");
  svg.classList.add("relation-graph-edges");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("viewBox", "0 0 " + layout.width + " " + layout.height);
  const defs = svgElement("defs");
  const createMarker = (id: string, classes: string[], color?: string) => {
    const marker = svgElement("marker");
    marker.id = id;
    marker.setAttribute("viewBox", "0 0 10 10");
    marker.setAttribute("refX", "8");
    marker.setAttribute("refY", "5");
    marker.setAttribute("markerWidth", "9");
    marker.setAttribute("markerHeight", "9");
    marker.setAttribute("orient", "auto");
    marker.setAttribute("markerUnits", "userSpaceOnUse");
    const arrow = svgElement("path");
    arrow.classList.add("relation-graph-arrow", ...classes);
    if (color) arrow.style.fill = color;
    arrow.setAttribute("d", "M 0 0 L 10 5 L 0 10 z");
    marker.append(arrow);
    defs.append(marker);
    return marker;
  };
  for (const direction of ["incoming", "outgoing"] as const) {
    createMarker(prefix + "-" + direction, [direction]);
  }
  const cycleMarkers = new Map<number, string>();
  for (const edge of layout.edges) {
    for (const { cycle } of edge.cyclePaths ?? []) {
      if (cycleMarkers.has(cycle)) continue;
      const id = prefix + "-cycle-" + cycle;
      createMarker(id, [], cycleColor(cycle));
      cycleMarkers.set(cycle, id);
    }
  }
  svg.append(defs);
  for (const edge of layout.edges) {
    if (edge.cyclePaths?.length) {
      for (const { cycle, path: route } of edge.cyclePaths) {
        const path = svgElement("path");
        path.classList.add("relation-graph-edge", edge.direction, "is-cyclic");
        path.setAttribute("d", route);
        path.setAttribute("stroke-width", String(edge.weight));
        path.setAttribute("marker-end", "url(#" + cycleMarkers.get(cycle) + ")");
        path.style.stroke = cycleColor(cycle);
        path.dataset.cycle = String(cycle);
        path.dataset.from = edge.from;
        path.dataset.to = edge.to;
        svg.append(path);
      }
      continue;
    }
    const path = svgElement("path");
    path.classList.add("relation-graph-edge", edge.direction);
    path.setAttribute("d", edge.path);
    path.setAttribute("stroke-width", String(edge.weight));
    path.setAttribute("marker-end", "url(#" + prefix + "-" + edge.direction + ")");
    path.dataset.from = edge.from;
    path.dataset.to = edge.to;
    svg.append(path);
  }
  world.append(svg);
  const highlight = (id: string, active: boolean) => {
    for (const edge of svg.querySelectorAll<SVGPathElement>(".relation-graph-edge")) {
      edge.classList.toggle("is-highlighted", active && (edge.dataset.from === id || edge.dataset.to === id));
    }
    svg.classList.toggle("has-highlight", active);
  };
  if (hasContainers) {
    const containersById = new Map(layout.containers!.map(container => [container.id, container]));
    const children = new Map<string, FocusedGraphContainerLayout[]>();
    for (const container of layout.containers!) {
      if (!container.parent || !containersById.has(container.parent)) continue;
      const list = children.get(container.parent);
      if (list) list.push(container);
      else children.set(container.parent, [container]);
    }
    const nodesByContainer = new Map<string, FocusedGraphNodeLayout[]>();
    for (const node of layout.nodes) {
      if (!node.container || !containersById.has(node.container)) continue;
      const list = nodesByContainer.get(node.container);
      if (list) list.push(node);
      else nodesByContainer.set(node.container, [node]);
    }
    const tones = new Map(layout.containers!.map((container, index) =>
      [container.id, containerTones[index % containerTones.length]]));
    const renderContainer = (container: FocusedGraphContainerLayout, parent?: FocusedGraphContainerLayout) => {
      const section = el("section", "relation-graph-container");
      section.dataset.module = container.id;
      section.dataset.depth = String(container.depth);
      applyBox(section, {
        x: container.box.x - (parent?.box.x ?? 0),
        y: container.box.y - (parent?.box.y ?? 0),
        width: container.box.width,
        height: container.box.height,
      });
      const tone = tones.get(container.id)!;
      section.style.backgroundColor = tone.background;
      section.style.borderColor = tone.border;
      const heading = el("h3", "", container.label || container.id);
      heading.title = container.id;
      section.append(heading);
      for (const child of children.get(container.id) ?? []) section.append(renderContainer(child, container));
      for (const node of nodesByContainer.get(container.id) ?? []) {
        section.append(createNodeCard(node, node.box.x - container.box.x, node.box.y - container.box.y,
          openModule, highlight, options));
      }
      return section;
    };
    for (const rootContainer of layout.containers!.filter(container =>
      !container.parent || !containersById.has(container.parent))) {
      world.append(renderContainer(rootContainer));
    }
    for (const node of layout.nodes) {
      if (node.container && containersById.has(node.container)) continue;
      world.append(createNodeCard(node, node.box.x, node.box.y, openModule, highlight, options));
    }
  } else {
    for (const group of layout.groups) {
      const nodes = layout.nodes.filter(node => node.role === group.role);
      const section = el("section", "relation-graph-group");
      section.dataset.role = group.role;
      applyBox(section, group.box);
      section.append(el("h3", "", groupTitles[group.role] + " · " + nodes.length));
      for (const node of nodes) {
        section.append(createNodeCard(node, node.box.x - group.box.x, node.box.y - group.box.y, openModule, highlight, options));
      }
      world.append(section);
    }
    const root = layout.nodes.find(node => node.role === "root");
    if (root) world.append(createNodeCard(root, root.box.x, root.box.y, openModule, highlight, options));
  }
  stage.append(world);
  viewport.append(stage);
  region.append(viewport);
  body.append(region);

  const syncZoomUi = () => {
    zoomValue.textContent = Math.round(zoom * 100) + "%";
    zoomIn.disabled = zoom >= MAX_ZOOM - 0.001;
    zoomOut.disabled = zoom <= MIN_ZOOM + 0.001;
  };
  const applyZoom = (next: number, anchor?: { x: number; y: number }) => {
    const value = clampZoom(next);
    if (value === zoom) return;
    const pointX = anchor?.x ?? viewport.clientWidth / 2;
    const pointY = anchor?.y ?? viewport.clientHeight / 2;
    const stageOffsetX = Math.max(0, (viewport.clientWidth - layout.width * zoom) / 2);
    const worldX = (viewport.scrollLeft + pointX - stageOffsetX) / zoom;
    const worldY = (viewport.scrollTop + pointY) / zoom;
    zoom = value;
    stage.style.width = layout.width * zoom + "px";
    stage.style.height = layout.height * zoom + "px";
    world.style.transform = "scale(" + zoom + ")";
    syncZoomUi();
    options.onZoomChange?.(zoom);
    const nextOffsetX = Math.max(0, (viewport.clientWidth - layout.width * zoom) / 2);
    viewport.scrollLeft = Math.max(0, nextOffsetX + worldX * zoom - pointX);
    viewport.scrollTop = Math.max(0, worldY * zoom - pointY);
  };
  zoomOut.addEventListener("click", () => applyZoom(zoom - ZOOM_STEP));
  zoomIn.addEventListener("click", () => applyZoom(zoom + ZOOM_STEP));
  fit.addEventListener("click", () => {
    const available = Math.min(viewport.clientWidth / layout.width, viewport.clientHeight / layout.height);
    // Round down so the fitted graph does not gain a scrollbar from rounding up a fraction of a percent.
    applyZoom(Math.floor(available * 100) / 100);
  });
  viewport.addEventListener("wheel", event => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const rect = viewport.getBoundingClientRect();
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1);
    applyZoom(zoom * Math.exp(-delta * 0.002), {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    });
  }, { passive: false });
  syncZoomUi();
  viewport.scrollLeft = Math.max(0, (stage.offsetWidth - viewport.clientWidth) / 2);
  viewport.scrollTop = Math.max(0, (stage.offsetHeight - viewport.clientHeight) / 2);
}
