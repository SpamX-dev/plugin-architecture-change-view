import type { Site } from "../../../framework/module-relations/types.js";
import { el } from "../views/dom.js";
import { openDiffDialog } from "../views/diff.js";
import { errorMessage } from "../view-model/types.js";

export async function openRelationSource(site: Site, load: () => Promise<{ text: string }>) {
  const dialog = openDiffDialog(site.file + ":" + site.line);
  dialog.classList.add("file-diff-dialog");
  const body = el("div", "relation-source", "Загрузка…");
  dialog.append(body);
  try {
    const { text } = await load();
    if (!dialog.open) return;
    const lines = text.split("\n");
    const mark = el("mark", "", lines[site.line - 1] || " ");
    const pre = el("pre", "");
    pre.append(document.createTextNode(lines.slice(0, site.line - 1).join("\n") + (site.line > 1 ? "\n" : "")),
      mark, document.createTextNode("\n" + lines.slice(site.line).join("\n")));
    body.replaceChildren(pre);
    mark.scrollIntoView({ block: "center", inline: "nearest" });
  } catch (cause) { body.textContent = errorMessage(cause); }
}
