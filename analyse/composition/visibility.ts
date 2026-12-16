import type { RelationEdge, Site } from "../../framework/module-relations/types.js";
import type { SnapshotModule } from "../../framework/snapshots/types.js";
import { declaredComposition } from "../../framework/contracts/types.js";

export interface CompositionVisibilityFinding {
  kind: "aggregator_dependency" | "composition_visibility";
  boundary: string;
  summary: string;
  evidence: (Site & { from: string; to: string })[];
}

/** Evaluates declared composition boundaries using direct dependencies from the selected snapshot. */
export function compositionVisibilityFindings(edges: RelationEdge[], modules: SnapshotModule[]): CompositionVisibilityFinding[] {
  const composition = new Map(modules.map(module => [module.directory, declaredComposition(module.document.contract)]));
  const direct = new Map<string, Set<string>>();
  for (const {from, to} of edges) {
    const targets = direct.get(from);
    if (targets) targets.add(to);
    else direct.set(from, new Set([to]));
  }

  const findings: CompositionVisibilityFinding[] = [];
  for (const {from, to, symbols} of edges) {
    const use = symbols.find(symbol => symbol.uses.length)?.uses[0];
    if (!use) continue;
    const evidence = [{from, to, ...use}];

    for (const boundary of [from, to]) {
      if (composition.get(boundary) !== "aggregator") continue;
      findings.push({kind:"aggregator_dependency", boundary, evidence,
        summary:`У агрегатора ${boundary} есть прямая зависимость ${from} → ${to}. Связи должны принадлежать его участникам.`});
    }

    // The root has no external consumers. Each other ancestor is a separate boundary.
    for (let separator = to.lastIndexOf("/"); separator > 0; separator = to.lastIndexOf("/", separator - 1)) {
      const boundary = to.slice(0, separator);
      if (from === boundary || from.startsWith(boundary + "/")) break;
      if (composition.get(boundary) !== "compositor" || direct.get(from)?.has(boundary)) continue;
      findings.push({kind:"composition_visibility", boundary, evidence,
        summary:`Модуль ${from} использует внутренний модуль ${to} без прямого обращения к композитору ${boundary}.`});
    }
  }
  return findings;
}
