import assert from "node:assert/strict";
import test from "node:test";
import { ownModuleStatus, type ModuleStatusSource } from "../web/web-ui/module-status/index.js";

test("own module status supplies the tree indicators without hidden-descendant totals", () => {
  const module: ModuleStatusSource = {
    analyses: {
      composition: { id: "composition", openFindings: 2 },
      implementation: { id: "implementation", openFindings: 0 },
    },
    analysisApplicable: ["composition", "implementation"],
    dependencyCycleCount: 1,
    descendantChanges: 4,
    documentState: "documented",
    filesStatus: "changed",
    contractStatus: "new",
  };
  assert.deepEqual(ownModuleStatus(module), {
    finding: "Открытые замечания модуля · 2",
    cycle: "Циклические зависимости модуля · 1",
    analysis: null,
    descendantChanges: 4,
    documentState: "documented",
    filesStatus: "changed",
    contractStatus: "new",
  });
});

test("own module status still marks incomplete analysis as requiring attention", () => {
  const status = ownModuleStatus({
    analyses: { composition: { id: "composition", openFindings: 0 } },
    analysisApplicable: ["composition", "implementation"],
    dependencyCycleCount: 0,
    descendantChanges: 0,
    documentState: "documented",
    filesStatus: "unchanged",
    contractStatus: "unchanged",
  });
  assert.equal(status.finding, undefined);
  assert.equal(status.cycle, undefined);
  assert.equal(status.analysis, "Требует анализа");
});
