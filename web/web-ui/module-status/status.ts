import type { ModuleSummary } from "../view-model/types.js";
import { moduleAnalysisStatus } from "../views/review-status.js";

type FindingCountSource = Pick<ModuleSummary, "analyses"> & {
  review?: {
    activeFindings?: number;
    findings?: number;
    assessment?: { current?: { verdict?: string } };
  } | null;
};

export type ModuleStatusSource = Pick<ModuleSummary,
  "analyses" | "analysisApplicable" | "descendantsNeedAnalysis" | "reviewStatus" | "review" |
  "dependencyCycleCount" | "descendantChanges" | "documentState" | "filesStatus" | "contractStatus">;

export interface ModuleStatusView {
  finding?: string;
  cycle?: string;
  analysis: string | null;
  descendantChanges: number;
  documentState: ModuleSummary["documentState"];
  filesStatus: ModuleSummary["filesStatus"];
  contractStatus: ModuleSummary["contractStatus"];
}

/** Older summaries may only carry the assessment or the total number of findings. */
export function moduleFindingCount(module: FindingCountSource) {
  if (module.analyses) return Object.values(module.analyses).reduce((sum, value) => sum + value.openFindings, 0);
  return module.review?.activeFindings ?? (module.review?.findings ||
    Number(module.review?.assessment?.current?.verdict === "violation"));
}

/** Computes the module's own status without descendant aggregation. */
export function ownModuleStatus(module: ModuleStatusSource): ModuleStatusView {
  const findings = moduleFindingCount(module);
  const cycles = module.dependencyCycleCount ?? 0;
  return {
    finding: findings ? "Открытые замечания модуля · " + findings : undefined,
    cycle: cycles ? "Циклические зависимости модуля · " + cycles : undefined,
    analysis: moduleAnalysisStatus(module),
    descendantChanges: module.descendantChanges,
    documentState: module.documentState,
    filesStatus: module.filesStatus,
    contractStatus: module.contractStatus,
  };
}
