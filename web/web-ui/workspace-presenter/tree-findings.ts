import type { ModuleSummary } from "../view-model/types.js";
import { treeParents } from "../view-model/tree-paths.js";
import { moduleFindingCount } from "../module-status/index.js";

type CountedModule = Pick<ModuleSummary, "key" | "directory" | "status" | "analyses" | "dependencyCycleCount"> & {
  review?: { activeFindings?: number; findings?: number; assessment?: { current?: { verdict: string } } } | null;
};

/** Свёрнутая строка включает замечания видимых потомков своей стороны сравнения. */
export function treeFindingCounts(modules: CountedModule[], expanded: Set<string>, parents = treeParents(modules),
  countFor: (module: CountedModule) => number = moduleFindingCount) {
  const counts = new Map(modules.map((module) => [module.key, countFor(module)]));
  for (const module of modules) {
    const count = countFor(module);
    if (!count || module.directory === ".") continue;
    let parent = parents.get(module.key);
    while (parent) {
      if (!expanded.has(parent.key)) counts.set(parent.key, (counts.get(parent.key) ?? 0) + count);
      parent = parents.get(parent.key);
    }
  }
  return counts;
}
