import { moduleRelations, supportsFile } from "../analyse/module-relations/graph.js";
import { allDependencyCycles, dependencyCycles } from "../analyse/implementation/dependency-cycles.js";
import { readRelationGraph, rebuildRelationGraph, RelationBuildError } from "../analyse/module-relations/store.js";
import { compositionVisibilityFindings } from "../analyse/composition/visibility.js";
import type { Snapshot, SnapshotModule } from "../framework/snapshots/types.js";
import type { DependencyCycleCheck } from "../framework/module-relations/types.js";
import { declaredComposition } from "../framework/contracts/types.js";
import { ApplicationError } from "./errors.js";

export async function getRelations(root: string, state: string | undefined, snapshot: Snapshot, directory: string | null) {
  return moduleRelations(await readRelationGraph(root, state, snapshot), snapshot, directory);
}

export async function getCompositionRelationIssues(root: string, state: string | undefined, snapshot: Snapshot, module: SnapshotModule) {
  if (!declaredComposition(module.document.contract)) return [];
  try {
    const graph = await readRelationGraph(root, state, snapshot);
    return graph ? compositionVisibilityFindings(graph.edges, snapshot.modules).filter(issue => issue.boundary === module.directory) : [];
  } catch {
    // The optional graph must not prevent opening the module card.
    return [];
  }
}

export async function getDependencyCycles(root: string, state: string | undefined, snapshot: Snapshot, module: SnapshotModule | null): Promise<DependencyCycleCheck> {
  if (!module) throw new ApplicationError("NOT_FOUND", "Модуль отсутствует в выбранном снимке.");
  if (!module.files.some(file => supportsFile(file.path))) return { status: "unsupported" };
  const graph = await readRelationGraph(root, state, snapshot);
  if (!graph) return { status: "unindexed" };
  const cycles = dependencyCycles(graph.edges, module.directory);
  const complete = allDependencyCycles(graph.edges, module.directory);
  return complete.length > cycles.length
    ? { status: "checked", cycles, allCycles: complete }
    : { status: "checked", cycles };
}

export async function getDependencyCycleCounts(root: string, state: string | undefined, snapshot: Snapshot): Promise<Map<string, number>> {
  try {
    const graph = await readRelationGraph(root, state, snapshot);
    if (!graph) return new Map();
    const owners = new Set(graph.edges.map(edge => edge.from));
    return new Map([...owners].map(owner => [owner, dependencyCycles(graph.edges, owner).length]));
  } catch {
    // Keep the tree usable when the optional graph cannot be read. The cycle panel shows the error.
    return new Map();
  }
}

export async function buildRelations(root: string, state: string | undefined, snapshot: Snapshot, directory: string | null) {
  try { return moduleRelations(await rebuildRelationGraph(root, state, snapshot), snapshot, directory); }
  catch (cause) {
    if (cause instanceof RelationBuildError) throw new ApplicationError(cause.code, cause.message);
    throw cause;
  }
}

export async function getRelationSource(root: string, state: string | undefined, snapshot: Snapshot, file: string) {
  const graph = await readRelationGraph(root, state, snapshot);
  if (!graph || !Object.hasOwn(graph.sources, file)) throw new ApplicationError("NOT_FOUND", "В графе этого снимка нет текста файла.");
  return { text: graph.sources[file] };
}
