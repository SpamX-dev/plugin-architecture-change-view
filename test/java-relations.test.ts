import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { GitTreeReader } from "../analyse/git-changes/git-tree.js";
import { readGitHeadRevision } from "../analyse/git-changes/capture.js";
import { extractJavaEdges } from "../analyse/module-relations/java.js";
import { readRelationGraph, rebuildRelationGraph, RelationBuildError } from "../analyse/module-relations/store.js";
import { createWorkspaceSession } from "../web/web-backend/workspace-session.js";
import { commitTestFiles, contractYaml, initTestRepository, writeModuleTree } from "./support.js";

test("Java relations resolve imports, wildcards, static members and qualified types with source evidence", () => {
  const app = [
    "package p.app;",
    "import p.lib.B;",
    "import static p.util.Tools.*;",
    "import static p.util.Tools.helper;",
    "import p.lib.*;",
    "import p.lib.Outer.Inner;",
    "import p.amb.Dup;",
    "import java.util.List;",
    "// import p.lib.CommentOnly;",
    "public class A extends B implements Iface {",
    "  private Inner field;",
    "  private Wild wild;",
    "  private p.lib.Other fully;",
    "  private List<String> strings;",
    "  void run(B argument) {",
    "    new p.lib.B();",
    "    String text = \"import p.lib.Fake;\";",
    "  }",
    "}",
  ].join("\n");
  const sources: Record<string, string> = {
    "app/A.java": app,
    "lib/B.java": "package p.lib; public class B {}",
    "lib/Other.java": "package p.lib; public class Other {}",
    "lib/Iface.java": "package p.lib; public interface Iface {}",
    "lib/Outer.java": "package p.lib; public class Outer { public static class Inner {} }",
    "lib/Wild.java": "package p.lib; public class Wild {}",
    "util/Tools.java": "package p.util; public class Tools { public static void helper() {} }",
    "amb/Dup1.java": "package p.amb; public class Dup {}",
    "amb/Dup2.java": "package p.amb; public class Dup {}",
  };
  const owners = new Map(Object.keys(sources).map(file => [file, file.startsWith("app/") ? "app"
    : file.startsWith("util/") ? "util" : "lib"]));
  const result = extractJavaEdges(sources, owners);
  assert.equal(result.indexed, 9);
  assert.deepEqual(result.edges.map(edge => [edge.from, edge.to]), [["app", "lib"], ["app", "util"]]);
  const lib = result.edges[0].symbols;
  assert.deepEqual(lib.map(symbol => symbol.id), [
    "java:p.lib.B", "java:p.lib.Iface", "java:p.lib.Outer.Inner", "java:p.lib.Other", "java:p.lib.Wild",
  ]);
  const lines = (id: string) => lib.find(symbol => symbol.id === id)!.uses.map(use => use.line);
  assert.deepEqual(lines("java:p.lib.B"), [2, 10, 15, 16]);
  assert.deepEqual(lines("java:p.lib.Iface"), [10]);
  assert.deepEqual(lines("java:p.lib.Outer.Inner"), [6, 11]);
  assert.deepEqual(lines("java:p.lib.Other"), [13]);
  assert.deepEqual(lines("java:p.lib.Wild"), [12]);
  const tools = result.edges[1].symbols.find(symbol => symbol.id === "java:p.util.Tools")!;
  assert.deepEqual(tools.uses.map(use => use.line), [3, 4]);
  assert.ok(result.edges.flatMap(edge => edge.symbols).every(symbol => !symbol.id.includes("Fake") &&
    !symbol.id.includes("CommentOnly") && !symbol.id.includes("Dup")));
  assert.equal(lib.find(symbol => symbol.id === "java:p.lib.B")!.uses[0].file, "app/A.java");
  assert.deepEqual(lib.find(symbol => symbol.id === "java:p.lib.B")!.definition, {
    file: "lib/B.java", line: 1, column: 29,
  });
});

test("Java resolves same-package types without imports and ignores ambiguous definitions", () => {
  const sources = {
    "app/SameUser.java": "package shared;\npublic class SameUser {\n  private Peer peer;\n  private Dup dup;\n}\n",
    "lib/Peer.java": "package shared;\npublic class Peer {}\n",
    "lib/Dup1.java": "package shared;\npublic class Dup {}\n",
    "lib/Dup2.java": "package shared;\npublic class Dup {}\n",
  };
  const owners = new Map(Object.keys(sources).map(file =>
    [file, file.startsWith("app/") ? "app" : "lib"]));
  const result = extractJavaEdges(sources, owners);
  assert.equal(result.indexed, 4);
  assert.deepEqual(result.edges.map(edge => [edge.from, edge.to]), [["app", "lib"]]);
  assert.deepEqual(result.edges[0].symbols.map(symbol => symbol.id), ["java:shared.Peer"]);
  assert.deepEqual(result.edges[0].symbols[0].uses, [{ file: "app/SameUser.java", line: 3, column: 11 }]);
});

test("mixed script and Java relations merge into one module edge and reject older caches", async t => {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "archiview-java-mixed-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  initTestRepository(root);
  await writeModuleTree(root, { app: ".", provider: "provider" });
  await mkdir(path.join(root, "provider"), { recursive: true });
  await mkdir(path.join(root, ".archiview/modules"), { recursive: true });
  await writeFile(path.join(root, ".archiview/modules/app.yaml"), contractYaml("app"));
  await writeFile(path.join(root, ".archiview/modules/provider.yaml"), contractYaml("provider"));
  await writeFile(path.join(root, "use.mjs"), 'import { value } from "./provider/value.mjs";\nexport const consumed = value;\n');
  await writeFile(path.join(root, "provider/value.mjs"), "export const value = true;\n");
  await writeFile(path.join(root, "Use.java"),
    "package com.acme.app;\nimport com.acme.provider.Thing;\npublic class Use { private Thing thing; }\n");
  await writeFile(path.join(root, "provider/Thing.java"),
    "package com.acme.provider;\npublic class Thing {}\n");
  commitTestFiles(root);
  const snapshot = await new GitTreeReader(root, root).working(await readGitHeadRevision(root));
  const graph = await rebuildRelationGraph(root, undefined, snapshot);
  assert.equal(graph.version, 6);
  assert.equal(graph.eligible, 4);
  assert.equal(graph.indexed, 4);
  assert.deepEqual(graph.edges.map(edge => [edge.from, edge.to]), [[".", "provider"]]);
  assert.ok(graph.edges[0].symbols.some(symbol => symbol.name === "Thing" && symbol.id.startsWith("java:")));
  assert.ok(graph.edges[0].symbols.some(symbol => !symbol.id.startsWith("java:") &&
    symbol.uses.some(use => use.file === "use.mjs")));
  assert.ok(graph.edges[0].symbols.some(symbol => symbol.id === "java:com.acme.provider.Thing"));
  assert.ok(graph.sources["use.mjs"]);
  assert.ok(graph.sources["Use.java"]);
  const workspace = await createWorkspaceSession({ root });
  t.after(() => workspace.close());
  const comparison = await workspace.getComparison();
  const relations = await workspace.getRelations({ view: comparison.id, path: "." });
  assert.equal(relations.ready, true);
  assert.deepEqual(await workspace.getDependencyCycles({ view: comparison.id, path: "." }), { status: "checked", cycles: [] });
  const [file] = await readdir(path.join(root, ".archiview/snapshots/relations"));
  const saved = path.join(root, ".archiview/snapshots/relations", file);
  const legacy = JSON.parse(await readFile(saved, "utf8"));
  await writeFile(saved, JSON.stringify({ ...legacy, version: 5 }));
  assert.equal(await readRelationGraph(root, undefined, snapshot), null);
});

test("a malformed Java file rejects the build without saving a partial graph", async t => {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "archiview-java-error-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  initTestRepository(root);
  await writeModuleTree(root, { app: "." });
  await mkdir(path.join(root, ".archiview/modules"), { recursive: true });
  await writeFile(path.join(root, ".archiview/modules/app.yaml"), contractYaml("app"));
  await writeFile(path.join(root, "Broken.java"), "public class Broken {\n");
  commitTestFiles(root);
  const snapshot = await new GitTreeReader(root, root).working(await readGitHeadRevision(root));
  await assert.rejects(rebuildRelationGraph(root, undefined, snapshot), (error: unknown) =>
    error instanceof RelationBuildError && error.code === "INCOMPLETE_VIEW" && /Broken\.java/.test(error.message));
  assert.equal(await readRelationGraph(root, undefined, snapshot), null);
});

test("the standalone distribution builds Java relations through its bundled worker", async t => {
  const temp = await mkdtemp(path.join(await realpath(tmpdir()), "archiview-java-package-"));
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 4 }));
  const root = path.join(temp, "project"), distribution = path.join(temp, "package");
  await mkdir(root, { recursive: true });
  initTestRepository(root);
  await writeModuleTree(root, { app: ".", provider: "provider" });
  await mkdir(path.join(root, ".archiview/modules"), { recursive: true });
  await mkdir(path.join(root, "provider"), { recursive: true });
  await writeFile(path.join(root, ".archiview/modules/app.yaml"), contractYaml("app"));
  await writeFile(path.join(root, ".archiview/modules/provider.yaml"), contractYaml("provider"));
  await writeFile(path.join(root, "Use.java"),
    "package com.acme.app;\nimport com.acme.provider.Thing;\npublic class Use { private Thing thing; }\n");
  await writeFile(path.join(root, "provider/Thing.java"),
    "package com.acme.provider;\npublic class Thing {}\n");
  commitTestFiles(root);
  await mkdir(distribution);
  for (const file of ["cli.mjs", "package.json", "java", "scip", "web"]) {
    await cp(path.join("dist", file), path.join(distribution, file), { recursive: true });
  }
  const run = promisify(execFile);
  const built = JSON.parse((await run(process.execPath, [
    path.join(distribution, "cli.mjs"), "--root", root, "--build-relations",
  ], { cwd: root, windowsHide: true })).stdout);
  assert.equal(built.indexed, 2);
  assert.equal(built.eligible, 2);
  assert.match(built.indexer, /java-parser/);
});
