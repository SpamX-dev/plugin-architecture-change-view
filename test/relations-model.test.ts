import assert from "node:assert/strict";
import test from "node:test";
import type { ModuleRelations, RelationPeer } from "../framework/module-relations/types.js";
import { buildRelationsView } from "../web/web-ui/relations/model.js";

function peer(directory: string, name: string, count: number): RelationPeer {
  const site = { file: directory + "/index.ts", line: 2, column: 1 };
  return {
    directory, name, count,
    symbols: [{
      id: directory + "/symbol", name,
      definition: { file: directory + "/index.ts", line: 1, column: 1 },
      uses: [{ ...site, text: "use" }],
    }],
  };
}

function relations(outgoing: RelationPeer[], incoming: RelationPeer[]): ModuleRelations {
  return { ready: true, indexer: "scip", indexed: 4, eligible: 5, outgoing, incoming };
}

test("relations model adapts direct module relations into a focused graph", () => {
  const view = buildRelationsView(
    relations(
      [peer("lib", "Библиотека", 2), peer("shared", "Общий модуль", 3)],
      [peer("app", "Приложение", 4), peer("shared", "Общий модуль", 5)],
    ),
    ".", "Корневой модуль", directory => directory !== "lib",
  );
  assert.equal(view.ready, true);
  if (!view.ready) return;
  assert.deepEqual(view.outgoing.map(item => [item.directory, item.canOpen]), [["lib", false], ["shared", true]]);
  assert.deepEqual(view.incoming.map(item => [item.directory, item.canOpen]), [["app", true], ["shared", true]]);
  const nodes = new Map(view.graph.nodes.map(node => [node.id, node]));
  assert.deepEqual(nodes.get("."), {
    id: ".", label: "Корневой модуль", role: "root", incomingCount: 9, outgoingCount: 5,
  });
  assert.deepEqual(nodes.get("shared"), {
    id: "shared", label: "Общий модуль", role: "mutual", incomingCount: 5, outgoingCount: 3,
  });
  assert.equal(nodes.get("app")?.role, "incoming");
  assert.equal(nodes.get("lib")?.role, "outgoing");
  assert.equal("canOpen" in nodes.get("shared")!, false);
  assert.deepEqual(view.graph.edges, [
    { id: "incoming:app", from: "app", to: ".", direction: "incoming", count: 4 },
    { id: "incoming:shared", from: "shared", to: ".", direction: "incoming", count: 5 },
    { id: "outgoing:lib", from: ".", to: "lib", direction: "outgoing", count: 2 },
    { id: "outgoing:shared", from: ".", to: "shared", direction: "outgoing", count: 3 },
  ]);
  assert.deepEqual(buildRelationsView({ ready: false }, ".", "Корневой модуль", () => true), { ready: false });
});

test("relations model marks every cycle membership on a directed graph edge", () => {
  const site = { file: "index.ts", line: 1, column: 1 };
  const step = (from: string, to: string) => ({ from, to, use: site });
  const view = buildRelationsView(
    relations(
      [peer("lib", "Библиотека", 1), peer("shared", "Общий модуль", 1)],
      [peer("shared", "Общий модуль", 1)],
    ),
    ".", "Корневой модуль", () => true,
    [
      [step(".", "shared"), step("shared", ".")],
      [step(".", "lib"), step("lib", "shared"), step("shared", ".")],
    ],
  );
  assert.equal(view.ready, true);
  if (!view.ready) return;
  const edges = new Map(view.graph.edges.map(edge => [edge.id, edge]));
  assert.deepEqual(edges.get("incoming:shared")?.cycles, [0, 1]);
  assert.deepEqual(edges.get("outgoing:shared")?.cycles, [0]);
  assert.deepEqual(edges.get("outgoing:lib")?.cycles, [1]);
});

test("relations model wraps displayed modules into ancestor containers up to their common module", () => {
  const view = buildRelationsView(
    relations(
      [peer("app/leaf2", "Второй", 1), peer("app/group/leaf3", "Третий", 1)],
      [peer("app/leaf2", "Второй", 1)],
    ),
    "app/leaf1", "Выбранный", () => true, [],
    {
      modules: [
        { directory: ".", label: "Корень" },
        { directory: "app", label: "Приложение" },
        { directory: "app/group", label: "Группа" },
        { directory: "app/leaf1", label: "Выбранный" },
        { directory: "app/leaf2", label: "Второй" },
        { directory: "app/group/leaf3", label: "Третий" },
      ],
    },
  );
  assert.equal(view.ready, true);
  if (!view.ready) return;
  assert.deepEqual(view.graph.containers, [
    { id: "app", label: "Приложение" },
    { id: "app/group", label: "Группа", parent: "app" },
  ]);
  const nodes = new Map(view.graph.nodes.map(node => [node.id, node]));
  assert.equal(nodes.get("app/leaf1")?.container, "app");
  assert.equal(nodes.get("app/leaf2")?.container, "app");
  assert.equal(nodes.get("app/group/leaf3")?.container, "app/group");
});
