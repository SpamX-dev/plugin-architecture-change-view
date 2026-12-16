import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFocusedGraph,
  layoutFocusedGraph,
  type FocusedGraphInput,
} from "../web/web-ui/relation-graph/index.js";

test("focused graph merges mutual peers and keeps the input unchanged", () => {
  const input: FocusedGraphInput = {
    focus: { id: "root", label: "Выбранный" },
    outgoing: [
      { id: "lib", label: "Библиотека", count: 2 },
      { id: "shared", label: "Общий", count: 3 },
    ],
    incoming: [
      { id: "app", label: "Приложение", count: 4 },
      { id: "shared", label: "Общий", count: 5 },
    ],
  };
  const original = structuredClone(input);
  const graph = buildFocusedGraph(input);
  assert.deepEqual(input, original);
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  assert.deepEqual(nodes.get("root"), {
    id: "root", label: "Выбранный", role: "root", incomingCount: 9, outgoingCount: 5,
  });
  assert.deepEqual(nodes.get("shared"), {
    id: "shared", label: "Общий", role: "mutual", incomingCount: 5, outgoingCount: 3,
  });
  assert.equal(nodes.get("app")?.role, "incoming");
  assert.equal(nodes.get("lib")?.role, "outgoing");
  assert.equal("canOpen" in nodes.get("shared")!, false);
  assert.deepEqual(graph.edges, [
    { id: "incoming:app", from: "app", to: "root", direction: "incoming", count: 4 },
    { id: "incoming:shared", from: "shared", to: "root", direction: "incoming", count: 5 },
    { id: "outgoing:lib", from: "root", to: "lib", direction: "outgoing", count: 2 },
    { id: "outgoing:shared", from: "root", to: "shared", direction: "outgoing", count: 3 },
  ]);
});

test("focused graph layout is deterministic, separates directions and routes every edge", () => {
  const graph = buildFocusedGraph({
    focus: { id: "root", label: "Выбранный" },
    outgoing: [
      { id: "out-a", label: "Исходящий А", count: 1 },
      { id: "out-b", label: "Исходящий Б", count: 7 },
      { id: "mutual-a", label: "Взаимный А", count: 2 },
      { id: "mutual-b", label: "Взаимный Б", count: 1 },
    ],
    incoming: [
      { id: "in-a", label: "Входящий А", count: 3 },
      { id: "in-b", label: "Входящий Б", count: 1 },
      { id: "mutual-a", label: "Взаимный А", count: 4 },
      { id: "mutual-b", label: "Взаимный Б", count: 2 },
    ],
  });
  const layout = layoutFocusedGraph(graph);
  assert.deepEqual(layoutFocusedGraph(graph), layout);
  assert.equal(layout.nodes.length, 7);
  assert.equal(layout.groups.length, 3);
  assert.equal(layout.edges.length, graph.edges.length);
  for (const [index, node] of layout.nodes.entries()) {
    for (const other of layout.nodes.slice(index + 1)) {
      const overlap = node.box.x < other.box.x + other.box.width && other.box.x < node.box.x + node.box.width &&
        node.box.y < other.box.y + other.box.height && other.box.y < node.box.y + node.box.height;
      assert.equal(overlap, false, `${node.id} overlaps ${other.id}`);
    }
  }
  const root = layout.nodes.find(node => node.role === "root")!;
  const incoming = layout.nodes.filter(node => node.role === "incoming");
  const outgoing = layout.nodes.filter(node => node.role === "outgoing");
  const mutual = layout.nodes.filter(node => node.role === "mutual");
  assert.ok(incoming.length === 2 && outgoing.length === 2 && mutual.length === 2);
  for (const node of incoming) assert.ok(node.box.x + node.box.width < root.box.x);
  for (const node of outgoing) assert.ok(node.box.x > root.box.x + root.box.width);
  for (const node of mutual) assert.ok(node.box.y + node.box.height < root.box.y);
  for (const edge of layout.edges) {
    assert.match(edge.path, /^M [\d.-]+ [\d.-]+ C /);
    assert.ok(edge.weight >= 1.4);
  }
  for (const node of mutual) {
    const incident = layout.edges.filter(edge => edge.from === node.id || edge.to === node.id);
    assert.deepEqual(incident.map(edge => edge.direction).sort(), ["incoming", "outgoing"]);
  }
});

test("a focus without direct neighbors still has a single root node", () => {
  const layout = layoutFocusedGraph(buildFocusedGraph({
    focus: { id: "root", label: "Одинокий" }, incoming: [], outgoing: [],
  }));
  assert.deepEqual(layout.nodes.map(node => node.role), ["root"]);
  assert.deepEqual(layout.groups, []);
  assert.deepEqual(layout.edges, []);
});

test("layout routes a separate arrow copy for every cycle through an edge", () => {
  const graph = buildFocusedGraph({
    focus: { id: "root", label: "Выбранный" },
    outgoing: [{ id: "lib", label: "Библиотека", count: 1 }],
    incoming: [{ id: "lib", label: "Библиотека", count: 1 }],
  });
  graph.edges.find(edge => edge.id === "outgoing:lib")!.cycles = [0, 1];
  const layout = layoutFocusedGraph(graph);
  assert.equal(layout.edges.length, graph.edges.length);
  const outgoing = layout.edges.find(edge => edge.id === "outgoing:lib")!;
  assert.deepEqual(outgoing.cyclePaths?.map(path => path.cycle), [0, 1]);
  assert.notEqual(outgoing.cyclePaths?.[0].path, outgoing.cyclePaths?.[1].path);
  assert.equal("cyclePaths" in layout.edges.find(edge => edge.id === "incoming:lib")!, false);
});

test("split layout puts incoming on the left, outgoing on the right and keeps parents as containers", () => {
  const graph = buildFocusedGraph({
    focus: { id: "app/selected", label: "Выбранный" },
    incoming: [
      { id: "app/mutual", label: "Взаимный", count: 2 },
      { id: "app/in", label: "Входящий", count: 1 },
    ],
    outgoing: [
      { id: "app/mutual", label: "Взаимный", count: 3 },
      { id: "lib/out", label: "Исходящий", count: 1 },
    ],
  });
  graph.containers = [
    { id: ".", label: "Корень" },
    { id: "app", label: "Приложение", parent: "." },
    { id: "lib", label: "Библиотека", parent: "." },
  ];
  for (const node of graph.nodes) {
    node.container = node.id.startsWith("app/") ? "app" : node.id.startsWith("lib/") ? "lib" : ".";
  }
  const layout = layoutFocusedGraph(graph);
  assert.deepEqual(layoutFocusedGraph(graph), layout);
  assert.deepEqual(layout.containers?.map(container => container.id).sort(), [".", "app", "lib"]);
  const containers = new Map(layout.containers!.map(container => [container.id, container]));
  const cards = layout.nodes.filter(node => node.id !== "app/mutual");
  const mutual = layout.nodes.filter(node => node.id === "app/mutual");
  assert.deepEqual(mutual.map(node => node.side).sort(), ["left", "right"]);
  assert.deepEqual(mutual.map(node => node.instanceId).sort(), ["left:app/mutual", "right:app/mutual"]);
  assert.equal(mutual.find(node => node.side === "left")?.role, "incoming");
  assert.equal(mutual.find(node => node.side === "left")?.outgoingCount, 0);
  assert.equal(mutual.find(node => node.side === "right")?.role, "outgoing");
  assert.equal(mutual.find(node => node.side === "right")?.incomingCount, 0);
  const root = layout.nodes.find(node => node.role === "root")!;
  const left = layout.nodes.find(node => node.id === "app/in")!;
  const right = layout.nodes.find(node => node.id === "lib/out")!;
  assert.ok(left.box.x + left.box.width < root.box.x);
  assert.ok(right.box.x > root.box.x + root.box.width);
  const app = containers.get("app")!;
  assert.ok(left.box.x >= app.box.x && left.box.y >= app.box.y);
  assert.ok(left.box.x + left.box.width <= app.box.x + app.box.width);
  assert.ok(left.box.y + left.box.height <= app.box.y + app.box.height);
  const lib = containers.get("lib")!;
  assert.ok(right.box.x >= lib.box.x && right.box.y >= lib.box.y);
  assert.ok(right.box.x + right.box.width <= lib.box.x + lib.box.width);
  assert.ok(lib.box.x >= app.box.x + app.box.width);
  const allCards = [...cards, ...mutual];
  for (let index = 0; index < allCards.length; index++) {
    for (const other of allCards.slice(index + 1)) {
      const overlap = allCards[index].box.x < other.box.x + other.box.width &&
        other.box.x < allCards[index].box.x + allCards[index].box.width &&
        allCards[index].box.y < other.box.y + other.box.height &&
        other.box.y < allCards[index].box.y + allCards[index].box.height;
      assert.equal(overlap, false, `${allCards[index].instanceId} overlaps ${other.instanceId}`);
    }
  }
  assert.equal(layout.edges.length, graph.edges.length);
});
