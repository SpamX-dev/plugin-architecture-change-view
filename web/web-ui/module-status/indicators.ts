import type { ModuleStatusView } from "./status.js";
import { el, findingMarker } from "../views/dom.js";
import { treeChangeBadges } from "../views/change-status.js";

type ModuleStatusIndicatorInput = Pick<ModuleStatusView,
  "finding" | "cycle" | "analysis" | "descendantChanges" | "documentState" | "filesStatus" | "contractStatus">;

/** Builds the single indicator sequence for a module status. */
export function moduleStatusIndicators(status: ModuleStatusIndicatorInput) {
  const markers: HTMLElement[] = [];
  const labels: string[] = [];
  if (status.finding) {
    markers.push(findingMarker(status.finding));
    labels.push(status.finding);
  }
  if (status.cycle) {
    markers.push(findingMarker(status.cycle, "cycle"));
    labels.push(status.cycle);
  }
  if (status.documentState !== "documented") {
    const title = status.documentState === "missing" ? "Нет контракта модуля" : "Контракт требует исправления";
    const marker = el("span", "missing-marker", "!");
    marker.title = title;
    markers.push(marker);
    labels.push(title);
  }
  if (status.descendantChanges) {
    const title = "Изменённые вложенные модули";
    const count = el("span", "descendant-count", status.descendantChanges);
    count.title = title;
    markers.push(count);
    labels.push(title + " · " + status.descendantChanges);
  }
  if (status.analysis) {
    const marker = el("span", "review-marker", "◷");
    marker.title = status.analysis;
    marker.setAttribute("role", "img");
    marker.setAttribute("aria-label", status.analysis);
    markers.push(marker);
    labels.push(status.analysis);
  }
  const changes = treeChangeBadges(status);
  markers.push(changes.markers);
  labels.push(changes.description);
  return { markers, labels, changeDescription: changes.description };
}
