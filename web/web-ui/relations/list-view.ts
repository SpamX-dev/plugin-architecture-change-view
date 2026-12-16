import type { Site } from "../../../framework/module-relations/types.js";
import type { RelationPeerView, RelationsView } from "./model.js";
import { el } from "../views/dom.js";
import { places } from "./format.js";

type ReadyRelations = Extract<RelationsView, { ready: true }>;
type OpenSite = (owner: string, site: Site) => void;

function textButton(text: string, action: () => void) {
  const button = el("button", "relation-link", text);
  button.type = "button";
  button.onclick = action;
  return button;
}

function moduleControl(peer: RelationPeerView, openModule: (directory: string) => void) {
  if (!peer.canOpen) {
    const unavailable = el("span", "relation-unavailable", peer.name);
    unavailable.title = "Модуль недоступен в текущем представлении";
    return unavailable;
  }
  return textButton(peer.name, () => openModule(peer.directory));
}

export function renderRelationsList(
  body: HTMLElement,
  data: ReadyRelations,
  owner: string,
  openModule: (directory: string) => void,
  openSite: OpenSite,
) {
  function section(heading: string, peers: RelationPeerView[], outgoing: boolean) {
    const section = el("section", "relations-group");
    section.append(el("h3", "", heading + " · " + peers.length));
    if (!peers.length) section.append(el("p", "relations-coverage", "В проиндексированном коде связей не найдено."));
    for (const peer of peers) {
      const details = el("details", "relation-peer");
      const summary = el("summary", "");
      summary.append(moduleControl(peer, openModule), el("span", "relation-count", places(peer.count)));
      details.append(summary);
      // Large modules may have thousands of uses. Construct evidence only when expanded.
      details.addEventListener("toggle", () => {
        if (!details.open || details.childElementCount > 1) return;
        for (const symbol of peer.symbols) {
          const item = el("details", "relation-symbol");
          const label = el("summary", "");
          label.append(el("code", "", symbol.name), el("span", "relation-count", places(symbol.uses.length)));
          item.append(label);
          item.addEventListener("toggle", () => {
            if (!item.open || item.childElementCount > 1) return;
            const target = symbol.definition;
            item.append(textButton("Объявление · " + target.file + ":" + target.line, () => openSite(outgoing ? peer.directory : owner, target)));
            for (const use of symbol.uses) {
              const row = el("div", "relation-use");
              row.append(textButton(use.file + ":" + use.line + ":" + use.column, () => openSite(outgoing ? owner : peer.directory, use)),
                el("code", "", use.text));
              item.append(row);
            }
          });
          details.append(item);
        }
      });
      section.append(details);
    }
    body.append(section);
  }
  section("Использует напрямую", data.outgoing, true);
  section("Напрямую используется в", data.incoming, false);
}
