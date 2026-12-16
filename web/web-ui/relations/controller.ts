import type { Site } from "../../../framework/module-relations/types.js";
import type { ArchiViewClient, ComparisonView, ModuleDetail } from "../view-model/types.js";
import { errorMessage } from "../view-model/types.js";
import { el } from "../views/dom.js";
import { renderDependencyCycles } from "./cycles-view.js";
import { coverageText } from "./format.js";
import { renderRelationsGraph } from "./graph-view.js";
import { renderRelationsList } from "./list-view.js";
import { buildRelationsView } from "./model.js";
import { openRelationSource } from "./source-view.js";
import { ownModuleStatus, type ModuleStatusView } from "../module-status/index.js";

type RelationsDisplay = "graph" | "parents" | "list";

function modeSwitch(host: HTMLElement, display: RelationsDisplay, select: (display: RelationsDisplay) => void) {
  const group = el("div", "relations-mode-switch");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "Представление связей");
  const buttons = new Map<RelationsDisplay, HTMLButtonElement>();
  for (const [value, label] of [["graph", "Граф"], ["parents", "Родители"], ["list", "Список"]] as const) {
    const button = el("button", "relations-mode-button", label);
    button.type = "button";
    button.dataset.relationsMode = value;
    button.setAttribute("aria-pressed", String(value === display));
    button.onclick = () => {
      display = value;
      for (const [key, item] of buttons) item.setAttribute("aria-pressed", String(key === display));
      select(display);
    };
    buttons.set(value, button);
    group.append(button);
  }
  host.replaceChildren(group);
}

export function createRelationsPanel(
  client: ArchiViewClient,
  loadStatuses: (view: ComparisonView) => Promise<void>,
) {
  const builds = new Map<string, Promise<unknown>>();
  let display: RelationsDisplay = "graph";
  let graphZoom = 1;
  return async function show(
    panel: HTMLElement,
    view: ComparisonView,
    module: ModuleDetail,
    select: (key: string) => void,
    mode: "relations" | "cycles" = "relations",
  ) {
    const box = el("div", "relations-panel");
    if (mode === "cycles") box.append(el("h3", "section-heading", "Циклические зависимости"));
    const action = el("button", "button button-quiet", "Построить связи проекта");
    const toolbar = el("div", "relations-toolbar");
    const modeHost = el("div", "relations-mode-host");
    toolbar.append(modeHost, action);
    const status = el("p", "relations-status", mode === "cycles" ? "Проверяем циклические зависимости…" : "Загрузка связей…");
    status.setAttribute("role", "status");
    const content = el("div", "relations-content");
    box.append(toolbar, status, content);
    panel.replaceChildren(box);
    const args = { view: view.id, path: module.key, repository: view.workspace?.repository };
    const current = !view.published && view.target.id === "current";
    action.hidden = !current || mode === "cycles";
    action.disabled = true;
    const modules = new Map(view.modules.map(m => [m.currentPath, m]));
    const openModule = (directory: string) => {
      const owner = modules.get(directory);
      if (owner) select(owner.key);
    };
    const openSite = (directory: string, site: Site) => {
      const owner = modules.get(directory);
      if (owner) void openRelationSource(site, () => client.getRelationSource({ ...args, path: owner.key, file: site.file }));
    };
    const statusFor = (directory: string): ModuleStatusView | undefined => {
      const summary = directory === module.directory
        ? view.modules.find(entry => entry.key === module.key) ?? modules.get(directory)
        : modules.get(directory);
      return summary ? ownModuleStatus(summary) : undefined;
    };
    action.onclick = () => {
      if (!builds.has(view.root)) {
        const task = client.buildRelations(args).then(() => {
          if (!view.watchCursor) void loadStatuses(view);
        }).finally(() => builds.delete(view.root));
        builds.set(view.root, task);
      }
      void show(panel, view, module, select, mode);
    };
    try {
      const pending = builds.get(view.root);
      if (current && pending) {
        status.textContent = "Строим связи всего проекта…";
        await pending;
        if (!box.isConnected) return;
      }
      if (!module.after) {
        content.append(el("p", "empty-state", "Модуль отсутствует в выбранном снимке."));
      } else if (mode === "cycles") {
        const result = await client.getDependencyCycles(args);
        if (!box.isConnected) return;
        renderDependencyCycles(content, result, directory => modules.get(directory)?.title ?? directory, openSite);
        action.hidden = !current || result.status !== "unindexed";
      } else {
        // Cycle highlighting is optional: the graph stays usable when the cycle check fails.
        const cycleRequest = client.getDependencyCycles(args).catch(() => undefined);
        const data = await client.getRelations(args);
        const cycleCheck = await cycleRequest;
        if (!box.isConnected) return;
        action.textContent = data.ready ? "Перестроить связи проекта" : "Построить связи проекта";
        const cycles = cycleCheck?.status === "checked" ? (cycleCheck.allCycles ?? cycleCheck.cycles) : [];
        const model = buildRelationsView(data, module.directory, module.title || module.name || module.directory,
          directory => modules.has(directory), cycles, {
            modules: view.modules.flatMap(entry => entry.currentPath
              ? [{ directory: entry.currentPath, label: entry.title || entry.name || entry.currentPath }]
              : []),
          });
        if (!model.ready) {
          modeHost.replaceChildren();
          content.replaceChildren(el("p", "empty-state", "Связи ещё не построены для этого снимка. Индексатор поддерживает TypeScript и JavaScript."));
        } else {
          const body = el("div", "relations-content-body");
          content.replaceChildren(el("p", "relations-coverage", coverageText(model)), body);
          const draw = () => {
            body.replaceChildren();
            if (display !== "list") {
              renderRelationsGraph(body, model.graph, openModule, {
                canOpen: directory => modules.has(directory),
                statusFor,
                zoom: graphZoom,
                onZoomChange: next => { graphZoom = next; },
                withParents: display === "parents",
              });
            } else {
              renderRelationsList(body, model, module.directory, openModule, openSite);
            }
          };
          modeSwitch(modeHost, display, next => {
            display = next;
            draw();
          });
          draw();
        }
      }
      status.remove();
    } catch (cause) {
      status.textContent = errorMessage(cause);
      if (mode === "cycles" && current) action.hidden = false;
    } finally { action.disabled = false; }
  };
}
