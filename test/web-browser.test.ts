import { registerHarness } from "../web/web-backend/host-bridge/channel.js";
import { commitTestFiles, writeModuleTree } from "./support.js";
/** Real browser acceptance of the built standalone app; never opens a host client. */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import type { Server } from "node:http";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { parse, stringify } from "yaml";
import type { ReviewInput } from "../framework/static-report/types.js";
import { createArchiView } from "../web/web-backend/web-service/http.js";
import type { ComparisonView } from "../module-operations/api.js";
import { createReviewInput } from "../analyse/module-review/review-input.js";
import { digest } from "../framework/serialization/digest.js";
import { captureWorkingTree } from "../analyse/git-changes/capture.js";

function completeChecks(input: ReviewInput) {
  if (input.manifest.analysis_type === "composition") input.report.extensions = {"archiview.composition": input.current.modules.filter(m => m.document.contract?.id !== input.module_id).map(m => ({moduleId:m.document.contract!.id, role:"executor", task:"Fixture task", assessment:"Fixture result"}))};
  input.report.analysis.coverage = {status:"complete", limitations:[]};
  for (const check of input.report.checks) {
    check.verdict = "consistent";
    check.explanation = "Проверено по сохранённым данным тестового среза.";
    check.evidence = [{snapshot:"current", fact_id:input.current.facts[0].id}];
  }
}

const browserOptions = { skip: process.env.ARCHIVIEW_BROWSER_TEST !== "1", timeout: 60_000 };

type DeferCleanup = (close: () => Promise<void>) => void;

// Close the browser and HTTP server before deleting the project they are reading.
async function fixtureCleanup(t: TestContext): Promise<DeferCleanup> {
  const pending: (() => Promise<void>)[] = [];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const close of pending.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "Browser fixture cleanup failed");
  });
  const defer: DeferCleanup = close => { pending.push(close); };
  await isolateHarnesses(defer);
  return defer;
}

async function browserProject(defer: DeferCleanup) {
  const root = await mkdtemp(path.join(os.tmpdir(), "archiview-browser-"));
  defer(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(root, "src"));
  const contract = (id: string, title: string) => stringify({ schema_version: 1, id, title, kind: "module",
    purpose: "Предоставлять функцию", boundaries: {}, invariants: {} });
  await writeModuleTree(root, { "browser-project": ".", "browser-feature": "src" });
  await writeFile(path.join(root, ".archiview/modules/browser-project.yaml"), contract("browser-project", "Браузерный проект"));
  await writeFile(path.join(root, ".archiview/modules/browser-feature.yaml"), contract("browser-feature", "Функция браузера"));
  await writeFile(path.join(root, "src/feature.ts"), "export const feature = 1;\n");
  const run = promisify(execFile);
  const git = (args: string[]) => run("git", args, { cwd: root, windowsHide: true });
  await git(["init", "-q"]);
  await git(["add", "."]);
  await git(["-c", "user.name=Browser Test", "-c", "user.email=browser@example.test", "commit", "-qm", "Initial feature"]);
  await writeFile(path.join(root, ".archiview/modules/browser-project.yaml"), contract("browser-project", "Новый заголовок проекта"));
  await git(["add", ".archiview/modules/browser-project.yaml"]);
  await git(["-c", "user.name=Browser Test", "-c", "user.email=browser@example.test", "commit", "-qm", "Update root contract"]);
  await writeFile(path.join(root, "src/feature.ts"), "export const feature = 2;\n");
  return root;
}

async function listen(defer: DeferCleanup, server: Server) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  defer(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return "http://127.0.0.1:" + address.port;
}

async function browserContext(defer: DeferCleanup) {
  const browser = await chromium.launch({ headless: true,
    ...(process.env.ARCHIVIEW_CHROMIUM_PATH ? { executablePath: process.env.ARCHIVIEW_CHROMIUM_PATH } : {}) });
  defer(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, permissions: ["clipboard-read", "clipboard-write"] });
  context.setDefaultTimeout(15_000);
  return context;
}

async function cliOrigin(defer: DeferCleanup, project: string) {
  const child = spawn(process.execPath, ["dist/cli.mjs", "--root", project, "--port", "0"], { windowsHide: true });
  defer(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const stopped = once(child, "exit");
    child.kill();
    await stopped;
  });
  let diagnostics = "";
  child.stderr.on("data", (part) => { diagnostics += part; });
  for await (const line of createInterface({ input: child.stdout })) {
    const match = /^ArchiView Local: (http:\/\/127\.0\.0\.1:\d+)$/.exec(line);
    if (match) return match[1];
  }
  throw new Error("Built CLI exited before listening. " + diagnostics);
}

test("project settings persist both switches and retain the project's harness choice", browserOptions, async t => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  const config = path.join(root, ".archiview", "agent-review.json");
  const other = {dsh:"dsh-000000000000000000000001"};
  await writeFile(config, JSON.stringify(other));
  const origin = await cliOrigin(defer, root);
  const page = await (await browserContext(defer)).newPage();
  await page.goto(origin);
  const open = page.getByRole("button", {name:"Настройки", exact:true});
  await open.click();
  const dialog = page.getByRole("dialog", {name:"Настройки проекта"});
  const auto = dialog.getByRole("checkbox", {name:"Автоанализ изменений"});
  const codex = dialog.getByRole("checkbox", {name:"Подключить хуки Codex"});
  await auto.check();
  await codex.check();
  await dialog.getByRole("status").getByText("Сохранено").waitFor();
  assert.deepEqual(JSON.parse(await readFile(config, "utf8")), {...other, enabled:true});
  await page.reload();
  await open.click();
  await page.waitForFunction(() => document.querySelector<HTMLFieldSetElement>(".project-settings fieldset")?.disabled === false);
  assert.equal(await auto.isChecked(), true);
  assert.equal(await codex.isChecked(), true);
  await auto.uncheck();
  await codex.uncheck();
  await dialog.getByRole("status").getByText("Сохранено").waitFor();
  assert.deepEqual(JSON.parse(await readFile(config, "utf8")), {...other, enabled:false});
  assert.deepEqual(JSON.parse(await readFile(path.join(root, ".codex", "hooks.json"), "utf8")).hooks, {});
});

test("composition controls available tabs and shows aggregator violations", browserOptions, async t => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  await writeModuleTree(root, { "browser-project": ".", "browser-feature": "src", "browser-part": "src/part" });
  const moduleDirectory = path.join(root, ".archiview/modules");
  const contract = async (id: string, composition: "aggregator" | "compositor") => {
    const file = path.join(moduleDirectory, id + ".yaml");
    const current = parse(await readFile(file, "utf8"));
    await writeFile(file, stringify({ ...current, extensions: {...current.extensions, "archiview.composition": composition} }));
  };
  await contract("browser-project", "compositor");
  await contract("browser-feature", "aggregator");
  await writeFile(path.join(root, "main.ts"), 'import { feature } from "./src/feature.js";\nexport const result = feature;\n');
  await mkdir(path.join(root, "src/part"));
  await writeFile(path.join(root, "src/part/index.ts"), "export const part = 1;\n");
  await writeFile(path.join(moduleDirectory, "browser-part.yaml"), stringify({
    schema_version: 1, id: "browser-part", title: "Деталь", kind: "module",
    purpose: "Предоставлять деталь", boundaries: {}, invariants: {},
  }));
  const app = await createArchiView({root});
  const view = await app.getComparison();
  await app.buildRelations({view:view.id, path:"."});
  const page = await (await browserContext(defer)).newPage();
  await page.goto(await listen(defer, app.server));
  const composition = page.locator("#tab-composition");
  const implementation = page.locator("#tab-implementation");
  const relations = page.locator("#tab-relations");
  const selected = page.getByRole("tab", {selected:true});
  await page.getByText("КОМПОЗИТОР", {exact:true}).waitFor();
  assert.equal(await composition.isVisible(), true);
  assert.equal(await relations.isVisible(), true);
  await implementation.click();

  await page.locator('.tree-row[data-directory="src"]').click();
  await page.getByText("АГРЕГАТОР", {exact:true}).waitFor();
  assert.equal(await implementation.isVisible(), false);
  assert.equal(await relations.isVisible(), false);
  assert.equal(await selected.getAttribute("id"), "tab-document");
  await composition.click();
  const issue = page.locator("[data-composition-issue]");
  await issue.getByText("src/feature.ts", {exact:true}).waitFor();
  assert.equal(await issue.getByText("src/part/index.ts", {exact:true}).count(), 0);
  await issue.getByText(/^main\.ts:\d+:\d+$/).waitFor();
  assert.match(await composition.innerText(), /Композиция · 2/);

  await page.locator('.tree-row[data-directory="src/part"]').click();
  await page.locator(".contract-paper").waitFor();
  assert.equal(await composition.isVisible(), false);
  assert.equal(await implementation.isVisible(), true);
  assert.equal(await relations.isVisible(), true);
  assert.equal(await selected.getAttribute("id"), "tab-document");
});

test("module relations build the project, reveal source lines and navigate to the consumer", browserOptions, async t => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  await writeFile(path.join(root,"main.ts"), 'import { feature } from "./src/feature.js";\nexport const result = feature;\n');
  const origin = await cliOrigin(defer,root);
  const page = await (await browserContext(defer)).newPage();
  await page.goto(origin);
  await page.getByRole("treeitem").filter({hasText:"Функция браузера"}).click();
  await page.getByRole("tab",{name:"Связи"}).click();
  await page.getByText("Связи ещё не построены для этого снимка.").waitFor();
  const comparisonRefresh = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === "/api/comparison" && url.searchParams.get("watch") === "true";
  });
  await page.getByRole("button",{name:"Построить связи проекта"}).click();
  await page.getByRole("region",{name:"Граф прямых зависимостей"}).waitFor();
  // Building relations changes the watched store and refreshes the card. Let that refresh finish
  // before opening evidence so the assertion does not race with the rerender.
  await comparisonRefresh;
  await page.waitForTimeout(500);
  await page.getByRole("region",{name:"Граф прямых зависимостей"}).waitFor();
  await page.getByRole("button",{name:"Список",exact:true}).click();
  await page.getByRole("heading", {name: "Использует напрямую · 0"}).waitFor();
  await page.getByRole("heading", {name: "Напрямую используется в · 1"}).waitFor();
  const peer = page.locator(".relation-peer").filter({hasText:"Новый заголовок проекта"});
  await peer.locator(":scope > summary").click({position:{x:5,y:8}});
  const symbol = peer.locator(".relation-symbol").filter({has:page.locator("summary code", {hasText:/^feature$/})});
  await symbol.locator("summary").click();
  await symbol.getByRole("button",{name:/main\.ts:2:/}).click();
  assert.equal(await page.locator("dialog mark").textContent(),"export const result = feature;");
  await page.getByRole("button",{name:"Закрыть",exact:true}).click();
  await symbol.getByRole("button",{name:/Объявление/}).click();
  assert.equal(await page.locator("dialog mark").textContent(),"export const feature = 2;");
  await page.getByRole("button",{name:"Закрыть",exact:true}).click();
  await peer.getByRole("button",{name:"Новый заголовок проекта"}).click();
  await page.locator("#module-title").getByText("Новый заголовок проекта",{exact:true}).waitFor();
  await page.getByRole("button",{name:"Функция браузера",exact:true}).waitFor();
});

test("relation graph fills the panel, switches views without reloading and recenters on a neighbor", browserOptions, async t => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  await writeFile(path.join(root, "main.ts"), 'import { feature } from "./src/feature.js";\nexport const result = feature;\n');
  const app = await createArchiView({ root });
  const view = await app.getComparison();
  await app.buildRelations({ view: view.id, path: "." });
  const page = await (await browserContext(defer)).newPage();
  let relationRequests = 0;
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/api/relations") relationRequests++;
  });
  await page.goto(await listen(defer, app.server));
  await page.getByRole("treeitem").filter({hasText:"Функция браузера"}).click();
  await page.getByRole("tab",{name:"Связи"}).click();
  const graph = page.getByRole("region",{name:"Граф прямых зависимостей"});
  await graph.waitFor();
  const graphMode = page.locator('[data-relations-mode="graph"]');
  const listMode = page.locator('[data-relations-mode="list"]');
  assert.equal(await graphMode.getAttribute("aria-pressed"), "true");
  assert.equal(await listMode.getAttribute("aria-pressed"), "false");
  const panelWidth = await page.locator("#document-panel").evaluate(node => node.clientWidth);
  const graphWidth = await graph.locator(".relations-graph-viewport").evaluate(node => node.clientWidth);
  assert.ok(graphWidth >= panelWidth - 4, `graph ${graphWidth}px should fill the ${panelWidth}px panel`);
  const projectNode = graph.getByRole("button",{name:/Новый заголовок проекта/});
  await projectNode.waitFor();
  await graph.locator(".relation-graph-node.is-root .tree-change-badges").waitFor();
  const treeBadges = await page.locator('.tree-row[data-directory="."] .tree-change-badges .tree-change-badge')
    .evaluateAll(nodes => nodes.map(node => [node.textContent, (node as HTMLElement).dataset.status]));
  const graphBadges = await projectNode.locator(".tree-change-badges .tree-change-badge")
    .evaluateAll(nodes => nodes.map(node => [node.textContent, (node as HTMLElement).dataset.status]));
  assert.deepEqual(graphBadges, treeBadges);
  assert.match(await projectNode.getAttribute("aria-label") ?? "", /Файлы|Контракт/);
  const zoomValue = page.locator(".relation-graph-zoom-value");
  await page.getByRole("button",{name:"Увеличить масштаб"}).click();
  assert.equal(await zoomValue.textContent(), "110%");
  assert.equal(relationRequests, 1);
  await listMode.click();
  await page.getByRole("heading",{name:"Напрямую используется в · 1"}).waitFor();
  assert.equal(relationRequests, 1);
  await graphMode.click();
  await graph.waitFor();
  assert.equal(await zoomValue.textContent(), "110%");
  assert.equal(relationRequests, 1);
  await projectNode.click();
  await page.locator("#module-title").getByText("Новый заголовок проекта",{exact:true}).waitFor();
  await graph.waitFor();
  await graph.getByRole("button",{name:/Функция браузера/}).waitFor();
  assert.equal(await graphMode.getAttribute("aria-pressed"), "true");
  assert.equal(await zoomValue.textContent(), "110%");
  assert.equal(relationRequests, 2);
  await page.getByRole("button",{name:"Вписать"}).click();
  const fitsViewport = await graph.locator(".relations-graph-viewport").evaluate(node =>
    node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight);
  assert.equal(fitsViewport, true);
});

test("relation graph colors each cycle and duplicates an arrow shared by several cycles", browserOptions, async t => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  await mkdir(path.join(root, "src/a"), { recursive: true });
  await mkdir(path.join(root, "src/b"), { recursive: true });
  await writeModuleTree(root, {
    "browser-project": ".", "browser-feature": "src", "browser-a": "src/a", "browser-b": "src/b",
  });
  const contract = (id: string, title: string) => stringify({
    schema_version: 1, id, title, kind: "module", purpose: "Предоставлять функцию", boundaries: {}, invariants: {},
  });
  for (const [id, title] of [["browser-a", "Модуль А"], ["browser-b", "Модуль Б"]]) {
    await writeFile(path.join(root, ".archiview/modules", id + ".yaml"), contract(id, title));
  }
  await writeFile(path.join(root, "main.ts"),
    'import { a } from "./src/a/index.js";\nexport const rootValue = 1;\nexport const result = a;\n');
  await writeFile(path.join(root, "src/a/index.ts"),
    'import { rootValue } from "../../main.js";\nimport { b } from "../b/index.js";\nexport const a = rootValue + b;\n');
  await writeFile(path.join(root, "src/b/index.ts"),
    'import { rootValue } from "../../main.js";\nexport const b = rootValue;\n');
  const app = await createArchiView({ root });
  const view = await app.getComparison();
  await app.buildRelations({ view: view.id, path: "." });
  const page = await (await browserContext(defer)).newPage();
  await page.goto(await listen(defer, app.server));
  await page.locator('.tree-row[data-directory="."]').click();
  await page.getByRole("tab", { name: "Связи" }).click();
  const graph = page.getByRole("region", { name: "Граф прямых зависимостей" });
  await graph.waitFor();
  const cyclic = graph.locator(".relation-graph-edge.is-cyclic");
  await cyclic.first().waitFor();
  const shared = graph.locator('.relation-graph-edge.is-cyclic[data-from="."][data-to="src/a"]');
  assert.equal(await shared.count(), 2);
  const sharedColors = await shared.evaluateAll(nodes =>
    nodes.map(node => getComputedStyle(node).stroke));
  assert.equal(new Set(sharedColors).size, 2);
  assert.deepEqual(
    await cyclic.evaluateAll(nodes => [...new Set(nodes.map(node => (node as SVGPathElement).dataset.cycle))].sort()),
    ["0", "1"],
  );
  assert.equal(await graph.locator('.relation-graph-edge.is-cyclic[data-from="src/a"][data-to="."]').count(), 1);
  assert.equal(await graph.locator('.relation-graph-edge.is-cyclic[data-from="src/b"][data-to="."]').count(), 1);
});

test("relation graph splits a mutual module onto both sides inside its parent container", browserOptions, async t => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  await mkdir(path.join(root, "src/a"), { recursive: true });
  await mkdir(path.join(root, "src/b"), { recursive: true });
  await writeModuleTree(root, {
    "browser-project": ".", "browser-feature": "src", "browser-a": "src/a", "browser-b": "src/b",
  });
  const contract = (id: string, title: string) => stringify({
    schema_version: 1, id, title, kind: "module", purpose: "Предоставлять функцию", boundaries: {}, invariants: {},
  });
  for (const [id, title] of [["browser-a", "Модуль А"], ["browser-b", "Модуль Б"]]) {
    await writeFile(path.join(root, ".archiview/modules", id + ".yaml"), contract(id, title));
  }
  await writeFile(path.join(root, "src/a/index.ts"),
    'import { b } from "../b/index.js";\nexport const a = b;\n');
  await writeFile(path.join(root, "src/b/index.ts"),
    'import { a } from "../a/index.js";\nexport const b = a;\n');
  const app = await createArchiView({ root });
  const view = await app.getComparison();
  await app.buildRelations({ view: view.id, path: "." });
  const page = await (await browserContext(defer)).newPage();
  await page.goto(await listen(defer, app.server));
  await page.locator('.tree-row[data-directory="src/a"]').click();
  await page.getByRole("tab", { name: "Связи" }).click();
  const graph = page.getByRole("region", { name: "Граф прямых зависимостей" });
  await graph.waitFor();
  assert.equal(await graph.locator(".relation-graph-node[data-module=\"src/b\"]").count(), 1);
  await page.locator('[data-relations-mode="parents"]').click();
  await page.locator('.relations-graph[data-layout="parents"]').waitFor();
  const container = graph.locator('.relation-graph-container[data-module="src"]');
  await container.waitFor();
  const left = container.locator('.relation-graph-node[data-module="src/b"][data-side="left"]');
  const right = container.locator('.relation-graph-node[data-module="src/b"][data-side="right"]');
  const selected = container.locator('.relation-graph-node[data-module="src/a"]');
  await left.waitFor();
  await right.waitFor();
  await selected.waitFor();
  assert.equal(await graph.locator('.relation-graph-node[data-module="src/b"]').count(), 2);
  const boxes = await Promise.all([left.boundingBox(), selected.boundingBox(), right.boundingBox()]);
  assert.ok(boxes[0] && boxes[1] && boxes[2]);
  assert.ok(boxes[0].x + boxes[0].width < boxes[1].x);
  assert.ok(boxes[2].x > boxes[1].x + boxes[1].width);
  assert.equal(await graph.locator(".relation-graph-edge.is-cyclic").count(), 2);
});

test("implementation and tree flag indexed cycles and clear them when the working snapshot changes", browserOptions, async t => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  await writeFile(path.join(root, "main.ts"), 'import "./src/feature.js";\nexport type Options = string;\n');
  await writeFile(path.join(root, "src/feature.ts"), 'import type { Options } from "../main.js";\nexport const feature: Options = "enabled";\n');
  commitTestFiles(root);
  const app = await createArchiView({ root });
  const page = await (await browserContext(defer)).newPage();
  await page.goto(await listen(defer, app.server));
  const feature = page.locator('.tree-row[data-directory="src"]');
  const project = page.locator('.tree-row[data-directory="."]');
  const implementation = page.getByRole("tab", {name:"Реализация"});
  const tabBug = implementation.locator(".cycle-bug");
  const featureBug = feature.getByRole("img", {name:"Циклические зависимости модуля · 1"});
  await feature.click();
  await implementation.click();
  await page.getByText(/Циклы не проверены/).waitFor();
  assert.equal(await tabBug.count(), 0);
  assert.equal(await featureBug.count(), 0);
  await page.getByRole("button", {name:"Построить связи проекта"}).click();
  await tabBug.waitFor();
  assert.equal(await implementation.getAttribute("aria-description"), "Циклические зависимости · 1");
  await featureBug.waitFor();
  await project.getByRole("img", {name:"Циклические зависимости модуля · 1"}).waitFor();
  await project.locator("[data-toggle]").click();
  await featureBug.waitFor({state:"hidden"});
  await project.getByRole("img", {name:"Циклические зависимости в модуле и вложенных модулях · 2"}).waitFor();
  await project.locator("[data-toggle]").click();
  await page.getByText("Функция браузера → Новый заголовок проекта → Функция браузера", {exact:true}).click();
  await page.getByRole("button", {name:/^main\.ts:1:/}).click();
  assert.equal(await page.locator("dialog mark").textContent(), 'import "./src/feature.js";');
  await page.getByRole("button", {name:"Закрыть",exact:true}).click();
  await page.getByRole("button", {name:/^src\/feature\.ts:1:/}).click();
  assert.equal(await page.locator("dialog mark").textContent(), 'import type { Options } from "../main.js";');
  await page.getByRole("button", {name:"Закрыть",exact:true}).click();
  assert.equal(await page.locator("#analyze-module").isEnabled(), true);

  const review = createReviewInput(digest(app.store.snapshotRoot), null, await captureWorkingTree(root),
    "browser-feature", {analysisType:"implementation"});
  completeChecks(review);
  review.report.assessment.current = {verdict:"needs_review", summary:"Замечание реализации."};
  review.report.analysis.model = review.manifest.model = {provider:"test", id:"cycle-fixture"};
  review.report.analysis.prompt_digest = review.manifest.prompt_digest = digest("Cycle indicator fixture");
  review.report.analysis.input_digest = digest(review.manifest);
  review.report.findings = [{id:"implementation-finding", kind:"responsibility_gap", severity:"warning",
    certainty:"confirmed", lifecycle:"unknown", summary:"Замечание реализации", clauses:[review.report.checks[0].contract],
    evidence:[{snapshot:"current", fact_id:review.current.facts[0].id}]}];
  await app.reports.saveReview(review);
  const tabFinding = implementation.locator(".finding-bug:not(.cycle-bug)");
  const featureFinding = feature.getByRole("img", {name:"Открытые замечания модуля · 1"});
  await tabFinding.waitFor();
  await featureFinding.waitFor();
  await tabBug.waitFor();
  await featureBug.waitFor();

  await writeFile(path.join(root, "main.ts"), "export type Options = string;\n");
  await page.getByText(/Циклы не проверены/).waitFor();
  await tabBug.waitFor({state:"hidden"});
  await featureBug.waitFor({state:"hidden"});
  await promisify(execFile)(process.execPath, ["dist/cli.mjs", "--root", root, "--build-relations"], {windowsHide:true});
  await page.getByText(/циклов через этот модуль не найдено/).waitFor();
  assert.equal(await tabBug.count(), 0);
  await tabFinding.waitFor();
  await featureFinding.waitFor();
  const timeline = page.locator("#timeline");
  await timeline.selectOption({label:"HEAD"});
  await tabBug.waitFor();
  await featureBug.waitFor();

  await page.route("**/api/comparison?**", async route => {
    const response = await route.fetch();
    const comparison: ComparisonView = await response.json();
    delete comparison.watchCursor;
    delete comparison.watchError;
    await route.fulfill({response, json:comparison});
  });
  await writeFile(path.join(root, "main.ts"), 'import "./src/feature.js";\nexport type Options = string;\nexport const enabled = true;\n');
  await timeline.selectOption("current");
  await page.getByText(/Циклы не проверены/).waitFor();
  await page.locator('.finding-card[data-finding-id="implementation-finding"]').waitFor();
  await page.getByRole("button", {name:"Построить связи проекта"}).click();
  await tabBug.waitFor();
  await featureBug.waitFor();
  await tabFinding.waitFor();
  assert.equal(await page.locator("#tab-composition").isVisible(), false);
  await project.click();
  await page.getByRole("tab", {name:"Композиция",exact:true}).click();
  assert.equal(await page.getByRole("heading", {name:"Циклические зависимости"}).count(), 0);
});

async function isolateHarnesses(defer: DeferCleanup) {
  const registry = await mkdtemp(path.join(os.tmpdir(), "archiview-menu-"));
  const old = process.env.ARCHIVIEW_BRIDGE_DIR;
  process.env.ARCHIVIEW_BRIDGE_DIR = registry;
  defer(async () => {
    if (old === undefined) delete process.env.ARCHIVIEW_BRIDGE_DIR;
    else process.env.ARCHIVIEW_BRIDGE_DIR = old;
    await rm(registry, { recursive: true, force: true });
  });
}

test("analysis menu refreshes registrations and delivers only on selecting a harness", browserOptions, async t => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  const app = await createArchiView({ root });
  const page = await (await browserContext(defer)).newPage();
  await page.goto(await listen(defer, app.server));
  await page.locator("#tab-composition").click();
  const trigger = page.locator("#analyze-module");
  await trigger.click();
  await page.getByText("Нет подключённых harness", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  let calls = 0;
  defer(await registerHarness({ kind: "codex", instance: "browser-test", async available() {}, async start(job) {
    calls++; assert.equal(job.repositoryRoot, root); return "test-chat";
  } }));
  await trigger.click();
  const action = page.getByRole("button", { name: "Codex", exact: true });
  await action.waitFor();
  assert.equal(calls, 0);
  const preparation = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/analysis");
  await action.click();
  assert.equal((await preparation).postDataJSON().analysisType, "composition");
  await page.locator("#analysis-status").filter({ hasText: "Отправлено в новый чат Codex" }).waitFor();
  assert.equal(calls, 1);
});

test("standalone browser loads modules, navigates history, copies analysis and fits mobile", browserOptions, async (t) => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  const origin = await cliOrigin(defer, root);
  const context = await browserContext(defer);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin);
  const feature = page.getByRole("treeitem").filter({ hasText: "Функция браузера" });
  const icon = await page.locator('link[rel="icon"]').evaluate((link: HTMLLinkElement) => link.href);
  const fallback = await page.request.get(origin + "/favicon.ico");
  assert.equal(fallback.url(), icon);
  assert.equal(fallback.status(), 200);
  assert.match(fallback.headers()["content-type"], /image\/svg\+xml/);
  await feature.waitFor();
  const rootItem = page.locator('.tree-row[data-key="."]');
  await rootItem.locator(".review-marker").waitFor();
  const featureStatuses = feature.locator(".tree-change-badge");
  const tooltip = page.locator("#tree-change-tooltip");
  assert.deepEqual(await featureStatuses.allInnerTexts(), ["F", "C"]);
  assert.equal(await feature.getAttribute("aria-description"), "Файлы изменены. Контракт без изменений.");
  assert.equal(await feature.locator(".tree-change-badge.changed").count(), 1);
  await tooltip.waitFor({ state: "hidden" });
  await featureStatuses.nth(0).hover();
  await tooltip.filter({ hasText: /^Файлы изменены$/ }).waitFor();

  const tree = page.locator("#tree");
  await featureStatuses.nth(1).evaluate(badge => {
    const scrollport = badge.closest<HTMLElement>("#tree")!;
    const height = Math.ceil(badge.getBoundingClientRect().bottom - scrollport.getBoundingClientRect().top) + 1;
    scrollport.style.flex = "0 0 " + height + "px";
  });
  await featureStatuses.nth(1).hover();
  await tooltip.filter({ hasText: /^Контракт без изменений$/ }).waitFor();
  const edge = await featureStatuses.nth(1).evaluate(badge => {
    const scrollport = badge.closest<HTMLElement>("#tree")!;
    const gap = scrollport.getBoundingClientRect().bottom - badge.getBoundingClientRect().bottom;
    return { gap, scrollable: scrollport.scrollHeight > scrollport.clientHeight };
  });
  assert.ok(edge.scrollable && edge.gap >= 0 && edge.gap <= 2, "the entire badge is at the bottom edge of the scrollport");
  // Playwright visibility alone does not account for clipping by a scroll container.
  const visibleFraction = await tooltip.evaluate(marker => new Promise<number>(resolve => {
    const observer = new IntersectionObserver(([entry]) => {
      observer.disconnect();
      resolve(entry.intersectionRatio);
    });
    observer.observe(marker);
  }));
  assert.ok(visibleFraction > 0.99, "the scrollport does not clip the tooltip");
  const tooltipBox = await tooltip.boundingBox();
  const badgesBox = await feature.locator(".tree-change-badges").boundingBox();
  assert.ok(tooltipBox && badgesBox && tooltipBox.x + tooltipBox.width <= badgesBox.x, "the tooltip leaves both badges exposed");
  await rootItem.locator(".tree-name").hover();
  await tooltip.waitFor({ state: "hidden" });
  await tree.evaluate(scrollport => scrollport.style.removeProperty("flex"));
  await rootItem.press("ArrowLeft");
  assert.equal(await rootItem.getAttribute("aria-expanded"), "false");
  assert.equal(await rootItem.evaluate(row => row === document.activeElement), true);
  await page.keyboard.press("ArrowRight");
  assert.equal(await rootItem.getAttribute("aria-expanded"), "true");
  await page.keyboard.press("ArrowDown");
  assert.equal(await feature.evaluate(row => row === document.activeElement), true);
  await page.keyboard.press("ArrowUp");
  assert.equal(await rootItem.evaluate(row => row === document.activeElement), true);
  await feature.click();
  await page.getByRole("heading", { name: "Функция браузера", exact: true }).waitFor();
  assert.equal(await page.locator("#module-meta #review-status .meta-value").innerText(), "Требует анализа");
  assert.equal(await feature.locator(".review-marker").getAttribute("title"), "Требует анализа");
  assert.equal(await page.locator('.tree-row[data-key="."] .review-marker').getAttribute("title"), "Требует анализа");
  await page.getByRole("tab", { name: /^Файлы/ }).click();
  await page.locator("#document-panel").getByText("feature.ts", { exact: true }).waitFor();
  await page.getByRole("tab", { name: "Контракт", exact: true }).click();
  await page.locator("#tab-implementation").click();
  await page.locator("#analyze-module").click();
  await page.getByRole("button", { name: "Копировать промпт", exact: true }).click();
  await page.getByText("Промпт скопирован. Вставьте его в чат с агентом.", { exact: false }).waitFor();
  const prompt = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(prompt, /browser-feature/);
  assert.match(prompt, /--complete-analysis/);
  const timeline = page.locator("#timeline");
  const revision = await timeline.locator("option").filter({ hasText: /^HEAD$/ }).getAttribute("value");
  assert.ok(revision?.startsWith("git-"));
  await timeline.selectOption(revision);
  await page.waitForFunction((id) => (document.querySelector("#timeline") as HTMLSelectElement).value === id && !(document.querySelector("#timeline") as HTMLSelectElement).disabled, revision);
  assert.equal(await rootItem.getAttribute("aria-description"), "Файлы без изменений. Контракт изменён.");
  await rootItem.locator(".tree-change-badge.changed").hover();
  await tooltip.filter({ hasText: /^Контракт изменён$/ }).waitFor();
  await timeline.selectOption("current");
  await page.waitForFunction(() => document.querySelector<HTMLSelectElement>("#timeline")?.value === "current"
    && !document.querySelector<HTMLSelectElement>("#timeline")?.disabled);
  await page.getByRole("button", { name: "Обновить", exact: true }).click();
  await page.getByRole("heading", { name: "Функция браузера", exact: true }).waitFor();
  const artifacts = await mkdtemp(path.join(os.tmpdir(), "archiview-browser-screenshots-"));
  defer(() => rm(artifacts, { recursive: true, force: true, maxRetries: 5 }));
  await page.screenshot({ path: path.join(artifacts, "web-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Модули", exact: true }).waitFor();
  await page.locator("#module-meta #review-status").waitFor({ state: "visible" });
  assert.equal(await page.locator("#review-status .meta-value").innerText(), "Требует анализа");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
  await page.screenshot({ path: path.join(artifacts, "web-mobile.png"), fullPage: true });
  // Own reviews remain independent: a parent relays a pending child only while collapsed.
  let childRequiresAnalysis = true;
  defer(() => page.unrouteAll({behavior:"wait"}));
  await page.route(url => url.pathname === "/api/review-statuses", async route => {
    const response = await route.fetch();
    const view: ComparisonView = await response.json();
    for (const module of view.modules) {
      const result = {id: "test", openFindings: 0};
      module.analyses = module.key === "src" && childRequiresAnalysis ? {} : {composition: result, implementation: result};
      module.descendantsNeedAnalysis = childRequiresAnalysis && module.key === ".";
      for (const scope of [module.reviewStatus!.self, module.reviewStatus!.subtree]) {
        Object.assign(scope.current, { status: "fresh", conflict: false });
        Object.assign(scope.change, { status: "stale", conflict: true });
      }
      if (childRequiresAnalysis) {
        module.reviewStatus!.subtree.current.status = "stale";
        if (module.key === "src") module.reviewStatus!.self.current.status = "stale";
      }
    }
    await route.fulfill({ response, json: view });
  });
  await page.getByRole("button", { name: "Обновить", exact: true }).click();
  await page.waitForFunction(() => !(document.querySelector("#refresh") as HTMLButtonElement).disabled &&
    !document.querySelector("#updated")?.textContent?.includes("Загружаем"));
  await page.setViewportSize({ width: 1440, height: 1000 });
  const parentRow = page.locator('.tree-row[data-key="."]');
  assert.equal(await parentRow.getAttribute("aria-expanded"), "true");
  assert.equal(await parentRow.locator(".review-marker").count(), 0);
  assert.equal(await feature.locator(".review-marker").getAttribute("title"), "Требует анализа");
  await parentRow.click();
  await page.getByRole("heading", { name: "Новый заголовок проекта", exact: true }).waitFor();
  assert.equal(await page.locator("#review-status").count(), 0, "the parent's card only shows its own analysis");
  await parentRow.locator("[data-toggle]").click();
  assert.equal(await parentRow.getAttribute("aria-expanded"), "false");
  assert.equal(await parentRow.locator(".review-marker").getAttribute("title"), "Вложенные модули требуют анализа");
  await page.screenshot({ path: path.join(artifacts, "web-analysis-collapsed.png"), fullPage: true });
  await page.getByRole("searchbox").fill("Функция браузера");
  assert.equal(await parentRow.getAttribute("aria-expanded"), "true");
  assert.equal(await parentRow.locator(".review-marker").count(), 0, "search reveals the pending child");
  await page.getByRole("searchbox").fill("");
  assert.equal(await parentRow.getAttribute("aria-expanded"), "false");
  assert.equal(await parentRow.locator(".review-marker").count(), 1);
  await parentRow.locator("[data-toggle]").click();
  assert.equal(await parentRow.locator(".review-marker").count(), 0);
  assert.equal(await feature.locator(".review-marker").count(), 1);
  await page.screenshot({ path: path.join(artifacts, "web-analysis-expanded.png"), fullPage: true });
  // An outdated comparison assessment alone does not demand current-input analysis.
  childRequiresAnalysis = false;
  await page.getByRole("button", { name: "Обновить", exact: true }).click();
  await page.waitForFunction(() => !(document.querySelector("#refresh") as HTMLButtonElement).disabled &&
    !document.querySelector("#updated")?.textContent?.includes("Загружаем"));
  assert.equal(await page.locator("#review-status").count(), 0);
  assert.equal(await page.locator(".tree-row .review-marker").count(), 0);
  assert.deepEqual(errors, []);
});

test("a user can create, edit, reopen and delete a module prototype", browserOptions, async t => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  const app = await createArchiView({ root });
  const page = await (await browserContext(defer)).newPage();
  await page.goto(await listen(defer, app.server));
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog");
  for (const rootPath of ["", "/"]) {
    await button("Новый прототип").click();
    await dialog.getByLabel("Путь от корня репозитория").fill(rootPath);
    for (const label of ["ID модуля", "Название", "Назначение"])
      await dialog.getByLabel(label, { exact: true }).fill("aaa");
    await button("Создать").click();
    await page.locator('.tree-row[data-directory="aaa"][aria-selected="true"]').waitFor();
    assert.equal(parse(await readFile(path.join(root, ".archiview/modules.tree"), "utf8")).aaa, "aaa");
    await button("Удалить прототип").click();
    await dialog.getByRole("button", { name: "Удалить", exact: true }).click();
    await page.locator('.tree-row[data-directory="aaa"]').waitFor({ state: "detached" });
  }
  await button("Новый прототип").click();
  await dialog.getByLabel("Путь от корня репозитория").fill("future/catalog");
  await dialog.getByLabel("ID модуля").fill("catalog");
  await dialog.getByLabel("Название", { exact: true }).fill("Каталог");
  assert.equal(await dialog.getByLabel("Первая обязанность", { exact: true }).count(), 0);
  await dialog.getByLabel("Назначение").fill("Выдавать карточку товара");
  await button("Создать").click();
  await page.getByRole("heading", { name: "Каталог", exact: true }).waitFor();
  await button("Редактировать контракт").click();
  const yaml = dialog.getByLabel("Контракт YAML");
  assert.match(await yaml.inputValue(), /^purpose:/m);
  assert.doesNotMatch(await yaml.inputValue(), /^responsibilities:/m);
  await yaml.fill((await yaml.inputValue()).replace("title: Каталог", "title: Каталог магазина"));
  await button("Сохранить").click();
  await page.getByRole("heading", { name: "Каталог магазина", exact: true }).waitFor();
  await page.reload();
  await button("Удалить прототип").click();
  await dialog.getByRole("button", { name: "Отмена" }).click();
  await button("Удалить прототип").click();
  await dialog.getByRole("button", { name: "Удалить", exact: true }).click();
  await page.locator('.tree-row[data-directory="future/catalog"]').waitFor({ state: "detached" });
  await assert.rejects(stat(path.join(root, ".archiview/modules/catalog.yaml")), { code: "ENOENT" });
  await page.locator("#timeline").selectOption({ label: "HEAD" });
  await button("Новый прототип").waitFor({ state: "hidden" });
});

test("the prototype parent picker builds the saved path from the chosen module and ID", browserOptions, async t => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  await mkdir(path.join(root, "src/tools"));
  await writeFile(path.join(root, "src/tools/format.ts"), "export const format = String;");
  const app = await createArchiView({ root });
  const origin = await listen(defer, app.server);
  const page = await (await browserContext(defer)).newPage();
  await page.goto(origin);
  await page.getByRole("button", { name: "Новый прототип" }).click();
  const dialog = page.getByRole("dialog");
  const trigger = dialog.getByRole("button", { name: /Родительский модуль/ });
  const tree = dialog.getByRole("tree", { name: "Родительский модуль" });
  const id = dialog.getByLabel("ID модуля", { exact: true });
  const directory = dialog.getByLabel("Путь от корня репозитория");
  await id.fill("catalog");
  assert.equal(await directory.inputValue(), "catalog");
  await trigger.click();
  const src = tree.getByRole("treeitem", { name: /Функция браузера/ });
  await src.locator(".prototype-branch-toggle").click();
  await tree.getByRole("treeitem", { name: /src\/tools/ }).click();
  await tree.waitFor({ state: "hidden" });
  assert.equal(await directory.inputValue(), "src/tools/catalog");
  await id.fill("stock");
  assert.equal(await directory.inputValue(), "src/tools/stock");
  await directory.fill("custom/manual");
  await id.fill("items");
  assert.equal(await directory.inputValue(), "custom/manual");
  await trigger.click();
  await tree.getByRole("treeitem", { name: "Корень репозитория" }).click();
  assert.equal(await directory.inputValue(), "items");
  await trigger.press("ArrowDown");
  await src.focus();
  await src.press("ArrowRight");
  await page.keyboard.press("Enter");
  assert.equal(await directory.inputValue(), "src/tools/items");
  await trigger.click();
  await page.keyboard.press("Escape");
  assert.equal(await trigger.getAttribute("aria-expanded"), "false");
  for (const label of ["Название", "Назначение"])
    await dialog.getByLabel(label, { exact: true }).fill("Товары");
  await dialog.getByRole("button", { name: "Создать", exact: true }).click();
  await page.locator('.tree-row[data-directory="src/tools/items"][aria-selected="true"]').waitFor();
  assert.equal(parse(await readFile(path.join(root, ".archiview/modules.tree"), "utf8")).items, "src/tools/items");
});

test("contract clauses can be edited, added, deleted and restored from the working tree", browserOptions, async t => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  const file = path.join(root, ".archiview/modules/browser-feature.yaml");
  const base = parse(await readFile(file, "utf8"));
  base.boundaries = { B1: "Первая граница", B2: "Вторая граница", B3: "Третья граница" };
  await writeFile(file, stringify(base));
  commitTestFiles(root);
  const working = structuredClone(base);
  working.boundaries.B1 = "Изменение перед удалением";
  delete working.boundaries.B2;
  await writeFile(file, stringify(working));
  const app = await createArchiView({ root });
  const origin = await listen(defer, app.server);
  const page = await (await browserContext(defer)).newPage();
  await page.goto(origin + "/#src");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog");
  const finish = async (name: string) => {
    await dialog.getByRole("button", { name, exact: true }).click();
    try { await dialog.waitFor({ state: "detached" }); }
    catch (error) { throw new Error(await dialog.getByRole("alert").innerText(), { cause: error }); }
  };
  const row = (id: string) => page.locator('.clause-row[data-clause-id="' + id + '"]');
  await page.locator(".contract-paper").getByRole("button", { name: "Редактировать назначение" }).click();
  assert.equal(await button("Удалить").count(), 0);
  await dialog.getByLabel("Текст пункта").fill("Новая формулировка обязанности");
  await finish("Сохранить");
  assert.equal(parse(await readFile(file, "utf8")).purpose, "Новая формулировка обязанности");
  for (const id of ["B1", "B3"]) {
    await button("Редактировать " + id).click();
    await finish("Удалить");
    assert.equal(await row(id).getAttribute("data-change-status"), "removed");
    assert.equal(await page.getByText("Пункт " + id + " удалён", { exact: true }).count(), 0);
  }
  for (const [section, id] of [["Границы", "B4"], ["Инварианты", "I1"]]) {
    await button("Добавить пункт · " + section).click();
    assert.equal(await dialog.getByRole("textbox").count(), 1);
    await dialog.getByLabel("Текст пункта").fill("Текст " + id);
    await finish("Добавить");
    await button("Редактировать " + id).waitFor();
  }
  await page.reload();
  await button("Редактировать B1").click();
  assert.equal(await dialog.getByLabel("Текст пункта").inputValue(), working.boundaries.B1);
  assert.equal(await dialog.getByLabel("Текст пункта").isEditable(), false);
  await finish("Восстановить");
  assert.deepEqual(parse(await readFile(file, "utf8")).boundaries, { B1: working.boundaries.B1, B4: "Текст B4" });
  await button("Редактировать B1").click();
  await finish("Откатить");
  assert.equal(await row("B1").getAttribute("data-change-status"), "unchanged");
  for (const id of ["B2", "B3"]) {
    await button("Редактировать " + id).click();
    assert.equal(await dialog.getByLabel("Текст пункта").inputValue(), base.boundaries[id]);
    await finish("Восстановить");
  }
  await button("Редактировать B4").click();
  await finish("Удалить");
  assert.equal(await row("B4").count(), 0);
  assert.deepEqual(Object.entries(parse(await readFile(file, "utf8")).boundaries), Object.entries(base.boundaries));
  await button("Добавить пункт · Границы").click();
  await finish("Восстановить B4");
  assert.equal(await row("B4").getAttribute("data-change-status"), "added");
  await button("Редактировать назначение").click();
  await finish("Откатить");
  assert.equal(parse(await readFile(file, "utf8")).purpose, base.purpose);
  await button("Редактировать I1").click();
  await dialog.getByLabel("Текст пункта").fill("Черновик");
  const external = (await readFile(file, "utf8")).replace("Текст I1", "Внешняя правка");
  await writeFile(file, external);
  await button("Сохранить").click();
  await dialog.getByRole("alert").filter({ hasText: "Контракт изменился" }).waitFor();
  assert.equal(await dialog.getByLabel("Текст пункта").inputValue(), "Черновик");
  assert.equal(await readFile(file, "utf8"), external);
  await button("Отмена").click();
  await page.locator("#timeline").selectOption({ label: "HEAD" });
  await button("Редактировать назначение").waitFor({ state: "detached" });
  await page.locator(".clause-row p").filter({ hasText: "Предоставлять функцию" }).waitFor();
  assert.equal(await page.getByRole("button", { name: /Редактировать|Добавить пункт|Восстановить/ }).count(), 0);
});

test("a native watch updates the selected files and review status after atomic saves, removals and commits", browserOptions, async t => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  const app = await createArchiView({ root });
  const origin = await listen(defer, app.server);
  const initial = await app.getComparison();
  for (const {key, analysisApplicable} of initial.modules) for (const analysisType of analysisApplicable ?? []) {
    const request = await app.prepareAnalysis({ view: initial.id, path: key, analysisType });
    const folder = path.join(root, ".archiview/snapshots/analysis", request.id);
    const input: ReviewInput = parse(await readFile(path.join(folder, "input.yaml"), "utf8"));
    completeChecks(input);
    input.report.analysis.model = input.manifest.model = { provider: "test", id: "watch-fixture" };
    input.report.analysis.prompt_digest = input.manifest.prompt_digest = digest("Watch integration fixture");
    input.report.assessment.current = { verdict: "consistent", summary: "Fixture" };
    await writeFile(path.join(folder, "result.yaml"), stringify(input, { aliasDuplicateObjects: false }));
    await app.analysis.complete(request.id);
  }
  const page = await (await browserContext(defer)).newPage();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(origin + "/#src");
  await page.getByRole("tab", {name: /^Файлы/}).click();
  const panel = page.locator("#document-panel");
  const source = panel.getByText("feature.ts", {exact: true});
  await source.waitFor();
  await page.waitForFunction(() => document.querySelector("#updated")?.textContent?.startsWith("Обновлено") &&
    !document.querySelector("#updated")?.textContent?.includes("Загружаем"));
  assert.equal(await page.locator("#review-status").count(), 0);
  // Atomic replacement with the HEAD bytes clears an existing diff, while the previous analysis expires.
  const temp = path.join(root, "src/editor.tmp");
  await writeFile(temp, "export const feature = 1;\n");
  const saved = performance.now();
  await rename(temp, path.join(root, "src/feature.ts"));
  await page.locator("#review-status").getByText("Требует анализа").waitFor();
  await panel.locator('.file-row[title="src/feature.ts"] .unchanged').waitFor();
  t.diagnostic("Atomic save to visible status and files: " + Math.round(performance.now() - saved) + " ms");
  assert.equal(await page.locator('.tree-row[data-key="."] .review-marker').count(), 0);
  const added = path.join(root, "src/new-file.ts");
  const name = panel.getByText("new-file.ts", {exact:true});
  await writeFile(added, "export const newValue = 1;\n");
  await name.waitFor();
  await rm(added);
  await name.waitFor({state:"hidden"});
  await writeFile(added, "export const newValue = 2;\n");
  await name.waitFor();
  const git = (...args: string[]) => promisify(execFile)("git", args, {cwd:root, windowsHide:true});
  await git("add", "src/new-file.ts");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "Add watched file");
  await panel.locator('.file-row[title="src/new-file.ts"] .unchanged').waitFor();
  assert.equal(await page.locator("#tab-files").getAttribute("aria-selected"), "true");
  assert.equal(new URL(page.url()).hash, "#src");
  const timeline = page.locator("#timeline");
  const revision = "git-" + (await git("rev-parse", "HEAD")).stdout.trim();
  await timeline.selectOption(revision);
  await page.waitForFunction(id => {
    const select = document.querySelector<HTMLSelectElement>("#timeline");
    return select?.value === id && !select.disabled;
  }, revision);
  let unexpectedReads = 0;
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname === "/api/comparison" && url.searchParams.get("target") === "current") unexpectedReads++;
  });
  await writeFile(path.join(root, "src/in-history.ts"), "later\\n");
  const untouched = await app.getComparison();
  assert.ok(untouched.modules.find(m => m.key === "src")?.filesChanged);
  assert.equal(await timeline.inputValue(), revision);
  assert.equal(unexpectedReads, 0);
  await timeline.selectOption("current");
  await panel.getByText("in-history.ts", {exact:true}).waitFor();
  assert.deepEqual(errors, []);
});

test("module files keep their directory and status on both sides of the comparison", browserOptions, async t => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  await mkdir(path.join(root, "docs"), { recursive: true });
  const oldPath = path.join(root, "docs/guide.md");
  await writeFile(oldPath, "Original guide");
  await writeFile(path.join(root, "docs/notes.md"), "Old notes\n");
  await writeFile(path.join(root, "docs/reference.md"), "First reference line\nSecond reference line\n");
  await promisify(execFile)("git", ["add", "docs"], { cwd: root });
  await promisify(execFile)("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "Add guide"], { cwd: root });
  await rm(oldPath);
  await writeFile(path.join(root, "docs/notes.md"), "Updated notes\n");
  await mkdir(path.join(root, "docs/v2"));
  await writeFile(path.join(root, "docs/v2/guide.md"), "New guide");
  await writeFile(path.join(root, "guide.md"), "Project guide");
  await writeFile(path.join(root, "binary.dat"), Buffer.from([0, 255]));
  await writeFile(path.join(root, "empty.txt"), "");

  const origin = await cliOrigin(defer, root);
  const page = await (await browserContext(defer)).newPage();
  await page.goto(origin);
  await page.getByRole("tab", { name: /^Файлы/ }).click();
  const files = page.locator(".files-box");
  const docs = files.locator(":scope > details").filter({ has: page.getByTitle("docs/", { exact: true }) });
  await docs.locator(':scope > .file-row[title="docs/guide.md"] .removed').waitFor();
  await files.locator(':scope > .file-row[title="guide.md"] .new').waitFor();
  const nested = docs.locator(':scope > details > .file-row[title="docs/v2/guide.md"]');
  await nested.locator(".new").waitFor();
  await nested.getByRole("button", { name: "Копировать путь docs/v2/guide.md" }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "docs/v2/guide.md");

  const dialog = page.getByRole("dialog", { name: "Просмотр файла" });
  assert.equal(await nested.getByRole("button").count(), 2, "only the status and copy-path actions are present");
  await nested.getByRole("button", { name: "Новый — docs/v2/guide.md" }).click();
  await dialog.getByText("New guide", { exact: true }).waitFor();
  assert.deepEqual(await dialog.locator(".added .line-number").allTextContents(), ["", "1"]);
  await dialog.getByText("Нет перевода строки в конце файла").waitFor();
  await page.keyboard.press("Escape");
  await files.getByRole("button", { name: "Удалён — docs/guide.md", exact: true }).click();
  await dialog.getByText("Original guide", { exact: true }).waitFor();
  assert.deepEqual(await dialog.locator(".removed .line-number").allTextContents(), ["1", ""]);
  await dialog.getByRole("button", { name: "Закрыть" }).click();
  for (const [file, message] of [["binary.dat", "Двоичный файл"], ["empty.txt", "Добавлен пустой файл."]]) {
    await files.getByRole("button", { name: "Новый — " + file, exact: true }).click();
    await dialog.getByText(message, { exact: false }).waitFor();
    await page.keyboard.press("Escape");
  }
  await files.getByRole("button", { name: "Изменён — docs/notes.md" }).press("Enter");
  await dialog.locator(".added").getByText("Updated notes", { exact: true }).waitFor();
  assert.equal(await dialog.locator(".removed .line-content").innerText(), "Old notes");
  await page.keyboard.press("Escape");
  const unchanged = files.getByRole("button", { name: "Без изменений — docs/reference.md" });
  await unchanged.press("Space");
  await dialog.getByText("Second reference line", { exact: true }).waitFor();
  assert.deepEqual(await dialog.locator(".same .line-content").allTextContents(), ["First reference line", "Second reference line"]);
  assert.equal(await dialog.locator(".added, .removed").count(), 0);
  await page.keyboard.press("Escape");
  assert.ok(await unchanged.evaluate(button => button === document.activeElement));

  await docs.locator(":scope > summary").press("Enter");
  await nested.waitFor({ state: "hidden" });
  await page.getByRole("tab", { name: "Контракт", exact: true }).click();
  await page.getByRole("tab", { name: /^Файлы/ }).click();
  await docs.locator(":scope > summary").waitFor();
  assert.equal(await docs.getAttribute("open"), null);
  await docs.locator(":scope > summary").click();
  await nested.waitFor();
});

test("the file viewer keeps its header in place while scrolling and loading more rows", browserOptions, async t => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  await writeFile(path.join(root, "long.md"), Array.from({ length: 550 }, (_, i) => "Line " + (i + 1)).join("\n"));
  const app = await createArchiView({ root });
  const origin = await listen(defer, app.server);
  const page = await (await browserContext(defer)).newPage();
  await page.goto(origin);
  await page.getByRole("tab", { name: /^Файлы/ }).click();
  await page.getByRole("button", { name: "Новый — long.md" }).click();
  const dialog = page.getByRole("dialog", { name: "Просмотр файла" });
  const rows = dialog.locator(".diff-lines");
  await rows.getByText("Line 1", { exact: true }).waitFor();
  const header = dialog.locator(".evidence-heading, .diff-heading, .diff-labels");
  const positions = () => header.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
  const initial = await positions();
  const more = rows.getByRole("button", { name: "Показать ещё" });
  await more.scrollIntoViewIfNeeded();
  assert.ok(await rows.evaluate(node => node.scrollTop > 0));
  assert.deepEqual(await positions(), initial);
  await more.click();
  await rows.getByText("Line 550", { exact: true }).scrollIntoViewIfNeeded();
  assert.deepEqual(await positions(), initial);
  await dialog.getByRole("button", { name: "Закрыть" }).click();
  await dialog.waitFor({ state: "hidden" });
});

test("the file tab starts at each snapshot's module directory and excludes its contract", browserOptions, async t => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  const name = "browser-feature.yaml";
  await mkdir(path.join(root, "src/docs"));
  await writeFile(path.join(root, "src/docs", name), "module notes");
  commitTestFiles(root);
  const contractPath = path.join(root, ".archiview/modules", name);
  await writeFile(contractPath, (await readFile(contractPath, "utf8")).replace("Функция браузера", "Новый заголовок"));

  const origin = await cliOrigin(defer, root);
  const page = await (await browserContext(defer)).newPage();
  await page.goto(origin + "/#src");
  await page.getByRole("heading", { name: "Новый заголовок", exact: true }).waitFor();
  await page.getByRole("tab", { name: /^Файлы/ }).click();
  const files = page.locator(".files-box");
  await files.getByText("2 всего").waitFor();
  assert.equal(await page.locator("#files-count").isVisible(), false);
  assert.equal(await page.locator("#module-meta").getByText("Описание изменено").isVisible(), true);
  await files.locator(':scope > .file-row[title="src/feature.ts"]').waitFor();
  assert.deepEqual(await files.locator("summary").allTextContents(), ["docs/"]);
  await files.getByRole("button", { name: "Копировать путь src/docs/" + name }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "src/docs/" + name);

  await rename(path.join(root, "src"), path.join(root, "renamed"));
  await writeModuleTree(root, { "browser-project": ".", "browser-feature": "renamed" });
  await page.goto(origin + "/#renamed");
  await page.reload();
  await page.getByRole("tab", { name: /^Файлы/ }).click();
  await files.getByText("4 всего").waitFor();
  assert.equal(await page.locator("#files-count").innerText(), "4");
  assert.deepEqual(await files.locator("summary").allTextContents(), ["docs/"]);
  const docs = files.locator(":scope > details");
  await docs.getByRole("button", { name: "Удалён — src/docs/" + name }).click();
  await page.getByRole("dialog").getByText("module notes", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await docs.getByRole("button", { name: "Новый — renamed/docs/" + name }).waitFor();
});

test("files and the selected analysis remain browsable while tree statuses load, fail and retry", browserOptions, async t => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  const app = await createArchiView({root});
  const origin = await listen(defer, app.server);
  const review = createReviewInput(digest(app.store.snapshotRoot), null, await captureWorkingTree(root),
    "browser-feature", {analysisType:"implementation"});
  completeChecks(review);
  review.report.analysis.model = review.manifest.model = {provider:"test", id:"loading-fixture"};
  review.report.analysis.prompt_digest = review.manifest.prompt_digest = digest("Independent module loading");
  review.report.analysis.input_digest = digest(review.manifest);
  review.report.assessment.current = {verdict:"consistent", summary:"Отчёт выбранного модуля"};
  await app.reports.saveReview(review);
  const page = await (await browserContext(defer)).newPage();
  let capture!: (route: import("playwright").Route) => void;
  const pending = new Promise<import("playwright").Route>(resolve => { capture = resolve; });
  await page.route("**/api/review-statuses?**", route => capture(route), {times:1});
  await page.goto(origin);
  const request = await pending;
  await page.locator('.tree-row[data-key="src"]').click();
  await page.getByRole("tab", {name:/^Файлы/}).click();
  await page.locator("#document-panel").getByText("feature.ts", {exact:true}).waitFor();
  assert.equal(await page.locator(".review-marker").count(),0);
  await page.locator("#tab-implementation").click();
  const report = page.locator(".review-body").getByText(review.report.assessment.current.summary, {exact:true});
  await report.waitFor();
  await request.fulfill({status:500,json:{error:"Ошибка чтения анализа"}});
  await page.locator("#updated").filter({hasText:"Ошибка чтения анализа"}).waitFor();
  assert.equal(await report.isVisible(), true);
  await page.route("**/api/review-statuses?**", async route => {
    const response = await route.fetch();
    const statuses = await response.json();
    await route.fulfill({response, json:{...statuses, diagnostics:["Предупреждение из отчёта анализа"]}});
  }, {times:1});
  await page.locator("#updated").getByRole("button",{name:"Повторить"}).click();
  await page.locator("#warning").filter({hasText:"Предупреждение из отчёта анализа"}).waitFor();
  await page.locator('.tree-row[data-key="."] .review-marker').waitFor();
  assert.equal(await page.locator('.tree-row[data-key="src"] .review-marker').count(), 0);
  assert.equal(await report.isVisible(), true);
});

test("a reused directory retains its exact module under search and status filters", browserOptions, async (t) => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  const child = path.join(root, "src/undocumented");
  await mkdir(child);
  await writeFile(path.join(child, "child.ts"), "export const child = 1;");
  await writeFile(path.join(root, ".archiview/modules/browser-feature.yaml"), "\nextensions:\n  archiview.roles: [queue-consumer, queue-producer]\n", { flag: "a" });
  const rootDocument = path.join(root, ".archiview/modules/browser-project.yaml");
  const rootText = await readFile(rootDocument, "utf8");
  const setRootRoles = (ids: string[]) => writeFile(rootDocument, rootText + stringify({ extensions: { "archiview.roles": ids } }));
  await setRootRoles(["domain", "storage"]);
  const git = (args: string[]) => promisify(execFile)("git", args, { cwd: root, windowsHide: true });
  await git(["add", ".archiview/modules/browser-project.yaml", "src/undocumented", ".archiview/modules/browser-feature.yaml"]);
  await git(["-c", "user.name=Browser Test", "-c", "user.email=browser@example.test", "commit", "-qm", "Add child before replacement"]);
  await rm(child, { recursive: true });
  await setRootRoles(["ui", "domain"]);
  await rm(path.join(root, ".archiview/modules/browser-feature.yaml"));
  await writeModuleTree(root, { "browser-project": ".", replacement: "src" });
  await writeFile(path.join(root, ".archiview/modules/replacement.yaml"), stringify({ schema_version: 1, id: "replacement", title: "Новая функция",
    kind: "module", purpose: "Показать замену", boundaries: {}, invariants: {},
    extensions: { "archiview.roles": ["http-client"], "example.owner": "team" } }));
  const origin = await listen(defer, (await createArchiView({ root })).server);
  const page = await (await browserContext(defer)).newPage();
  await page.goto(origin);
  const rows = page.locator('.tree-row[data-directory="src"]');
  await rows.last().waitFor();
  assert.equal(await rows.count(), 2);
  const rootRow = page.locator('.tree-row[data-directory="."]');
  const badges = (selector: string) => page.locator(selector + " .role-badge").evaluateAll(nodes =>
    nodes.map(node => [node.textContent, (node as HTMLElement).dataset.changeStatus]));
  assert.deepEqual(await badges('.tree-row[data-directory="."]'), [["ui", "added"], ["domain", "unchanged"]]);
  await rootRow.click();
  await page.getByRole("heading", { name: "Роли по контракту" }).waitFor();
  assert.deepEqual((await page.locator(".contract-paper h3").allTextContents()).slice(0, 4),
    ["Роли по контракту", "Назначение", "Границы", "Инварианты"]);
  assert.equal(await page.locator("[data-clause-section=purpose]").count(), 1);
  assert.deepEqual(await badges(".contract-roles"), [["ui", "added"], ["domain", "unchanged"], ["storage", "removed"]]);
  await page.locator(".filter-chip.removed").click();
  assert.deepEqual(await rows.evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.key)), ["src::removed"]);
  assert.equal(await rows.locator(".tree-roles").count(), 0);
  await rows.click();
  await page.getByRole("heading", { name: "Функция браузера", exact: true }).waitFor();
  await page.locator('.clause-row[data-change-status="removed"]').waitFor();
  assert.deepEqual(await badges(".contract-roles"), [["queue-consumer", "removed"], ["queue-producer", "removed"]]);
  const removedChild = page.locator('.tree-row[data-directory="src/undocumented"]');
  await removedChild.click();
  await page.getByRole("button", { name: "Открыть описание родителя" }).click();
  await page.getByRole("heading", { name: "Функция браузера", exact: true }).waitFor();
  await removedChild.click();
  await page.locator("#breadcrumbs").getByRole("button", { name: "src", exact: true }).click();
  await page.getByRole("heading", { name: "Функция браузера", exact: true }).waitFor();
  await page.locator(".filter-chip.all").click();
  await page.locator("#search").fill("replacement");
  assert.deepEqual(await rows.evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.key)), ["src::new"]);
  assert.equal(await rows.locator('.role-badge[data-change-status="added"]').innerText(), "http-client");
  await rows.click();
  await page.getByRole("heading", { name: "Новая функция", exact: true }).waitFor();
  await page.locator('.clause-row[data-change-status="added"]').waitFor();
  assert.deepEqual(await page.locator(".contract-roles li").allTextContents(), ["http-client"]);
  assert.match(await page.locator(".contract-extra").first().innerText(), /example\.owner/);
});

test("a workspace keeps identical modules, history and deep links scoped to each repository", browserOptions, async (t) => {
  const defer = await fixtureCleanup(t);
  const root = await mkdtemp(path.join(os.tmpdir(), "archiview-browser-workspace-"));
  defer(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const revisions = new Map<string, string>();
  for (const name of ["alpha", "beta"]) {
    const repo = path.join(root, name);
    await mkdir(path.join(repo, "src"), { recursive: true });
    await writeModuleTree(repo, { project: ".", feature: "src" });
    for (const id of ["project", "feature"]) {
      await writeFile(path.join(repo, ".archiview/modules", id + ".yaml"), stringify({
        schema_version: 1, id, kind: "module", title: name + " " + id,
        purpose: name + " implementation", boundaries: {}, invariants: {},
      }));
    }
    await writeFile(path.join(repo, "src/feature.ts"), "export const feature = 1;\n");
    const git = (args: string[]) => promisify(execFile)("git", args, { cwd: repo, windowsHide: true });
    await git(["init", "-q"]);
    await git(["add", "."]);
    await git(["-c", "user.name=Browser Test", "-c", "user.email=test@example.invalid", "commit", "-qm", name + " initial"]);
    revisions.set(name, "git-" + (await git(["rev-parse", "HEAD"])).stdout.trim());
  }
  const origin = await listen(defer, (await createArchiView({ root })).server);
  const page = await (await browserContext(defer)).newPage();
  await page.goto(origin);
  const alpha = page.locator('[data-repository="alpha"][data-key="src"]');
  const beta = page.locator('[data-repository="beta"][data-key="src"]');
  await alpha.click();
  await page.getByRole("heading", { name: "alpha feature", exact: true }).waitFor();
  assert.ok(await page.getByRole("searchbox", { name: "Найти модуль в загруженных репозиториях" }).isVisible());
  assert.match(await page.locator("#module-total").getAttribute("title") ?? "", /1 из 2/);
  await page.locator('[data-repository-root="beta"]').click();
  await beta.click();
  await page.getByRole("heading", { name: "beta feature", exact: true }).waitFor();
  await page.locator(".contract-purpose").getByText("beta implementation", { exact: true }).waitFor();
  assert.ok(await page.getByRole("searchbox", { name: "Найти модуль", exact: true }).isVisible());
  assert.equal(await page.locator("#module-total").getAttribute("title"), "");
  assert.ok(await alpha.isVisible(), "the other open repository stays accessible");
  assert.equal(await alpha.getAttribute("aria-selected"), "false");
  assert.equal(await beta.getAttribute("aria-selected"), "true");
  const betaHeader = page.locator('[data-repository-root="beta"]');
  await betaHeader.press("ArrowLeft");
  assert.equal(await betaHeader.getAttribute("aria-expanded"), "false");
  assert.equal(await beta.count(), 0);
  await page.keyboard.press("ArrowRight");
  assert.equal(await betaHeader.getAttribute("aria-expanded"), "true");
  assert.equal(await beta.getAttribute("aria-selected"), "true");
  const timeline = page.locator("#timeline");
  const betaRevision = revisions.get("beta")!;
  assert.equal(await timeline.locator('option[value="' + revisions.get("alpha") + '"]').count(), 0);
  await timeline.selectOption(betaRevision);
  await page.waitForFunction((id) => {
    const node = document.querySelector<HTMLSelectElement>("#timeline");
    return node?.value === id && !node.disabled;
  }, betaRevision);
  await alpha.click();
  await page.getByRole("heading", { name: "alpha feature", exact: true }).waitFor();
  assert.equal(await timeline.locator('option[value="' + betaRevision + '"]').count(), 0);
  await beta.click();
  await page.getByRole("heading", { name: "beta feature", exact: true }).waitFor();
  assert.equal(await timeline.inputValue(), betaRevision);

  let capture!: (route: import("playwright").Route) => void;
  const pendingAlpha = new Promise<import("playwright").Route>((resolve) => { capture = resolve; });
  await page.route("**/api/module?**", (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (query.get("repository") === "alpha" && query.get("path") === "src") return capture(route);
    return route.continue();
  });
  await alpha.click();
  const late = await pendingAlpha;
  const oldDetail = await late.fetch();
  await beta.click();
  await page.locator(".contract-purpose").getByText("beta implementation", { exact: true }).waitFor();
  const received = page.waitForResponse((response) => response.url() === late.request().url());
  await late.fulfill({ response: oldDetail });
  await received;
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  assert.ok(await page.locator(".contract-purpose").getByText("beta implementation", { exact: true }).isVisible());
  assert.equal(await beta.getAttribute("aria-selected"), "true");

  const repositoriesRequested: (string | null)[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/comparison") repositoriesRequested.push(url.searchParams.get("repository"));
  });
  await page.reload();
  await page.getByRole("heading", { name: "beta feature", exact: true }).waitFor();
  await page.locator("#updated").filter({ hasText: /^Обновлено/ }).waitFor();
  assert.deepEqual(repositoriesRequested, ["beta"]);
  await page.locator("#tab-implementation").click();
  await page.locator("#analyze-module").click();
  await page.getByRole("button", { name: "Копировать промпт", exact: true }).click();
  await page.getByText("Промпт скопирован. Вставьте его в чат с агентом.", { exact: false }).waitFor();
  const prompt = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(prompt.includes('"project":' + JSON.stringify(path.join(root, "beta"))));

  repositoriesRequested.length = 0;
  await page.evaluate(() => history.replaceState(null, "", "#?repository=removed&module=src"));
  await page.reload();
  await page.getByRole("heading", { name: "alpha project", exact: true }).waitFor();
  await page.locator("#updated").filter({ hasText: /^Обновлено/ }).waitFor();
  assert.deepEqual(repositoriesRequested, ["removed", null]);

  repositoriesRequested.length = 0;
  await page.route("**/api/comparison?**", (route) => route.fulfill({
    status: 500, json: { code: "INTERNAL_ERROR", error: "Ошибка чтения истории beta" },
  }));
  await page.evaluate(() => history.replaceState(null, "", "#?repository=beta&module=src"));
  await page.reload();
  await page.getByText("Ошибка чтения истории beta", { exact: true }).waitFor();
  assert.deepEqual(repositoriesRequested, ["beta"]);
});

test("analysis reuses a prepared request after clipboard denial and refreshes only after import", browserOptions, async t => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  const app = await createArchiView({ root });
  const page = await (await browserContext(defer)).newPage();
  let preparedCount = 0;
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/analysis") preparedCount++;
  });
  await page.goto(await listen(defer, app.server) + "/#src");
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true, value: Promise.reject.bind(Promise, new DOMException("Нет разрешения", "NotAllowedError")),
    });
  });
  const copy = page.getByRole("button", { name: "Копировать промпт", exact: true });
  const preparation = page.waitForResponse(response => new URL(response.url()).pathname === "/api/analysis");
  await page.locator("#tab-implementation").click();
  await page.locator("#analyze-module").click();
  await copy.click();
  const request = await (await preparation).json();
  const status = page.locator("#analysis-status");
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>("#analyze-module")?.disabled);
  assert.match(await status.textContent() ?? "", /Не удалось скопировать промпт: Нет разрешения/);
  await page.evaluate(() => Reflect.deleteProperty(navigator.clipboard, "writeText"));
  await page.locator("#tab-implementation").click();
  await page.locator("#analyze-module").click();
  await copy.click();
  await status.filter({hasText: "Ожидаем импорт"}).waitFor();
  assert.equal(preparedCount, 1);
  assert.equal((await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n"), request.prompt);
  assert.equal((await app.getAnalysis({ id: request.id })).status, "prepared");

  await page.evaluate(() => {
    const blocked = new Promise<void>(resolve => {
      document.addEventListener("finish-test-copy", () => resolve(), { once: true });
    });
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true, value: Promise.resolve.bind(Promise, blocked),
    });
  });
  await page.locator("#analyze-module").click();
  await copy.click();
  await page.getByRole("button", { name: "Подготавливаем…" }).waitFor();
  const pollWhileCopying = await page.waitForResponse(response => new URL(response.url()).pathname === "/api/analysis/" + request.id);
  assert.ok(pollWhileCopying.ok());
  await page.evaluate(() => {
    document.dispatchEvent(new Event("finish-test-copy"));
    Reflect.deleteProperty(navigator.clipboard, "writeText");
  });
  await page.locator("#analyze-module:enabled").waitFor();

  const folder = path.join(root, ".archiview/snapshots/analysis", request.id);
  const result: ReviewInput = parse(await readFile(path.join(folder, "input.yaml"), "utf8"));
  completeChecks(result);
  result.report.analysis.model = result.manifest.model = { provider: "test", id: "browser-import" };
  result.report.analysis.prompt_digest = result.manifest.prompt_digest = digest("Standalone import fixture");
  result.report.assessment.current = { verdict: "consistent", summary: "Проверка из браузерного теста" };
  await writeFile(path.join(folder, "result.yaml"), stringify(result, { aliasDuplicateObjects: false }));
  assert.equal((await app.getAnalysis({ id: request.id })).status, "prepared");
  await app.analysis.complete(request.id);
  await page.locator(".review-body").waitFor();
  assert.equal(await page.locator("#document-panel #analyze-module").count(), 0);
  await page.getByText("Полный отчёт", { exact: true }).click();
  await page.locator(".raw-document pre").filter({ hasText: "Проверка из браузерного теста" }).waitFor();
});

test("a commit without saved analysis stays read-only", browserOptions, async t => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  const app = await createArchiView({ root });
  const page = await (await browserContext(defer)).newPage();
  await page.goto(await listen(defer, app.server) + "/#src");
  const timeline = page.locator("#timeline");
  const revision = await timeline.getByRole("option", { name: "HEAD", exact: true }).getAttribute("value");
  assert.ok(revision);
  await timeline.selectOption(revision);
  await page.waitForFunction(target => {
    const picker = document.querySelector<HTMLSelectElement>("#timeline")!;
    return picker.value === target && !picker.disabled;
  }, revision);
  await page.locator("#tab-implementation").click();
  await page.getByText("В этом коммите анализ не сохранён.", { exact: true }).waitFor();
  assert.equal(await page.locator("#document-panel #analyze-module").count(), 0);
});

test("an import retries a temporary card error while its files tab stays selected", browserOptions, async t => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  const app = await createArchiView({ root });
  const page = await (await browserContext(defer)).newPage();
  // Exercise request polling independently of the working tree's native change notification.
  await page.route("**/api/changes?**", () => {});
  await page.goto(await listen(defer, app.server) + "/#src");
  await page.locator("#tab-implementation").click();
  await page.locator("#analyze-module").click();
  const preparation = page.waitForResponse(response => new URL(response.url()).pathname === "/api/analysis");
  await page.getByRole("button", { name: "Копировать промпт", exact: true }).click();
  const request = await (await preparation).json();
  await page.locator("#analysis-status").filter({hasText: "Промпт скопирован"}).waitFor();
  await page.locator("#tab-files").click();

  const folder = path.join(root, ".archiview/snapshots/analysis", request.id);
  const result: ReviewInput = parse(await readFile(path.join(folder, "input.yaml"), "utf8"));
  completeChecks(result);
  result.report.analysis.model = result.manifest.model = { provider: "test", id: "card-retry" };
  result.report.analysis.prompt_digest = result.manifest.prompt_digest = digest("Card refresh fixture");
  result.report.assessment.current = { verdict: "consistent", summary: "Проверен выбранный срез" };
  await writeFile(path.join(folder, "result.yaml"), stringify(result, { aliasDuplicateObjects: false }));
  let refreshAttempts = 0;
  await page.route("**/api/module?**", route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("path") === "src" && ++refreshAttempts === 1)
      return route.fulfill({ status: 503, json: { error: "Карточка временно недоступна" } });
    return route.continue();
  });
  const reloaded = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === "/api/module" && url.searchParams.get("path") === "src" && response.ok();
  });
  await app.analysis.complete(request.id);
  await reloaded;
  assert.ok(refreshAttempts >= 2, "a temporary card error must keep the imported request available for refresh");
  assert.equal(await page.locator("#timeline").inputValue(), "current");
  assert.equal(await page.locator("#tab-files").getAttribute("aria-selected"), "true");
  await page.locator("#tab-implementation").click();
  await page.getByText("Проверен выбранный срез", { exact: true }).waitFor();
});

test("navigation cancels an in-flight analysis poll and resumes it only on return", browserOptions, async (t) => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  const app = await createArchiView({ root });
  const origin = await listen(defer, app.server);
  const context = await browserContext(defer);
  const page = await context.newPage();
  await page.clock.install();
  let received!: (route: import("playwright").Route) => void;
  const firstPoll = new Promise<import("playwright").Route>((resolve) => { received = resolve; });
  let pollCount = 0;
  await page.route("**/api/analysis/*", (route) => {
    if (++pollCount === 1) { received(route); return; }
    return route.continue();
  });
  await page.goto(origin);
  await page.locator("#tab-implementation").click();
  await page.locator("#analyze-module").click();
  await page.getByRole("button", { name: "Копировать промпт", exact: true }).click();
  await page.locator("#analysis-status").filter({hasText: "Промпт скопирован."}).waitFor();
  await page.clock.fastForward(3100);
  const oldPoll = await firstPoll;
  const status = await (await oldPoll.fetch()).json();

  const targets: string[] = [];
  let selected!: (route: import("playwright").Route) => void;
  const firstNavigation = new Promise<import("playwright").Route>((resolve) => { selected = resolve; });
  await page.route("**/api/comparison?**", (route) => {
    const target = new URL(route.request().url()).searchParams.get("target")!;
    targets.push(target);
    if (targets.length === 1) { selected(route); return; }
    return route.continue();
  });
  const timeline = page.locator("#timeline");
  const revision = await timeline.getByRole("option", { name: "HEAD", exact: true }).getAttribute("value");
  assert.ok(revision);
  await timeline.selectOption(revision);
  const selection = await firstNavigation;
  await oldPoll.fulfill({ json: { ...status, status: "completed" } });
  await selection.fulfill({ status: 500, json: { error: "История временно недоступна" } });
  const retry = page.getByRole("button", { name: "Повторить", exact: true });
  await retry.waitFor();
  await page.clock.runFor(6100);
  assert.equal(pollCount, 1, "the failed history selection must keep its retry without resuming the previous poll");
  await retry.click();
  const waitForTarget = (id: string) => page.waitForFunction((target) => {
    const select = document.querySelector<HTMLSelectElement>("#timeline");
    return select?.value === target && !select.disabled;
  }, id);
  await waitForTarget(revision);
  assert.deepEqual(targets, [revision, revision], "late completion cannot supersede the user's history selection");
  await page.clock.fastForward(6000);
  assert.equal(pollCount, 1);

  // The inactive response was discarded. Re-entering that exact view must ask the server again.
  await timeline.selectOption("current");
  await waitForTarget("current");
  const resumed = page.waitForResponse((response) => new URL(response.url()).pathname.startsWith("/api/analysis/"));
  await page.clock.fastForward(3100);
  await resumed;
  await timeline.selectOption(revision);
  await waitForTarget(revision);
  await page.clock.fastForward(6000);
  assert.equal(pollCount, 2, "a prepared request in another view must stay idle");
});

test("retry preserves the failed navigation and reloads a comparison only for an expired module view", browserOptions, async (t) => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  const app = await createArchiView({ root });
  const origin = await listen(defer, app.server);
  const page = await (await browserContext(defer)).newPage();
  await page.goto(origin);
  await page.locator(".contract-paper").waitFor();
  const timeline = page.locator("#timeline");
  const revision = await timeline.getByRole("option", { name: "HEAD", exact: true }).getAttribute("value");
  assert.ok(revision);

  const comparisons: string[] = [];
  await page.route("**/api/comparison?**", (route) => {
    comparisons.push(new URL(route.request().url()).search);
    if (comparisons.length === 1) return route.fulfill({ status: 500, json: { error: "История недоступна" } });
    return route.continue();
  });
  const modules: string[] = [];
  let received!: (route: import("playwright").Route) => void;
  const previousModule = new Promise<import("playwright").Route>((resolve) => { received = resolve; });
  let nextModule: "hold" | "fail" | "expire" | undefined = "hold";
  await page.route("**/api/module?**", (route) => {
    const action = nextModule;
    nextModule = undefined;
    modules.push(new URL(route.request().url()).search);
    if (action === "hold") { received(route); return; }
    if (action === "fail") return route.fulfill({ status: 500, json: { error: "Модуль недоступен" } });
    if (action === "expire") return route.fulfill({ status: 409, json: { code: "STALE_VIEW", error: "Сравнение устарело" } });
    return route.continue();
  });
  const treeItem = (label: string) => page.getByRole("treeitem").filter({ hasText: label });
  await treeItem("Функция браузера").click();
  const held = await previousModule;
  await timeline.selectOption(revision);
  await page.getByText("История недоступна", { exact: true }).waitFor();
  await held.fulfill({ status: 500, json: { error: "Поздний отказ прежнего модуля" } });
  const retry = page.getByRole("button", { name: "Повторить", exact: true });
  await retry.click();
  await page.locator(".contract-paper").waitFor();
  assert.equal(await timeline.inputValue(), revision);
  assert.deepEqual(comparisons, [comparisons[0], comparisons[0]]);
  assert.equal(new URLSearchParams(comparisons[0]).get("target"), revision);

  nextModule = "fail";
  await treeItem("Новый заголовок проекта").click();
  await page.getByText("Модуль недоступен", { exact: true }).waitFor();
  const failedModule = modules.at(-1);
  await retry.click();
  await page.locator(".contract-paper").waitFor();
  assert.equal(modules.at(-1), failedModule, "retry uses the same view and module");
  assert.equal(comparisons.length, 2);

  nextModule = "expire";
  await treeItem("Функция браузера").click();
  await page.getByText("Сравнение устарело", { exact: true }).waitFor();
  await retry.click();
  await page.locator(".contract-paper").waitFor();
  assert.equal(comparisons.length, 3);
  assert.equal(comparisons[2], comparisons[1]);
  assert.equal(new URLSearchParams(modules.at(-1)).get("path"), "src");
});

test("retrying a finding link reveals the original clause only after its document loads", browserOptions, async (t) => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  const app = await createArchiView({ root });
  const origin = await listen(defer, app.server);
  const review = createReviewInput(digest(app.store.snapshotRoot), null, await captureWorkingTree(root), "browser-project", {analysisType:"composition"});
  completeChecks(review);
  review.report.assessment.current = {verdict:"needs_review", summary:"Замечания композиции."};
  const reference = review.report.checks.find((check) => check.contract.id === "purpose")!.contract;
  review.report.analysis.model = review.manifest.model = { provider: "test", id: "browser-fixture" };
  review.report.analysis.prompt_digest = review.manifest.prompt_digest = digest("Finding navigation fixture");
  review.report.analysis.input_digest = digest(review.manifest);
  review.report.findings = [{ id: "finding-link", kind: "responsibility_gap", severity: "warning",
    certainty: "confirmed", lifecycle: "unknown", summary: "Проверить пункт", clauses: [reference],
    evidence: [{ snapshot: "current", fact_id: review.current.facts[0].id }] }];
  review.report.findings.unshift({ ...review.report.findings[0], id: "another-finding", summary: "Другое замечание" });
  await app.reports.saveReview(review);

  const page = await (await browserContext(defer)).newPage();
  await page.goto(origin);
  await page.locator("#tab-composition").click();
  await page.getByRole("heading", {name: "browser-feature", exact: true}).waitFor();
  assert.equal(await page.locator("#document-panel").getAttribute("aria-labelledby"), "tab-composition");
  const card = page.locator('.finding-card[data-finding-id="finding-link"]');
  const fix = card.getByRole("button", { name: "Исправить", exact: true });
  await fix.click();
  await card.locator(".finding-picker").getByText("Нет подключённых harness").waitFor();
  await card.locator(".finding-picker").getByRole("button", { name: "Копировать промпт" }).click();
  await card.locator(".finding-fix-status").filter({hasText: "Промпт скопирован."}).waitFor();
  const fixPrompt = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(fixPrompt.includes("finding-link"));
  assert.ok(fixPrompt.includes(JSON.stringify(root)));
  const delivered: string[] = [];
  defer(await registerHarness({kind: "dsh", instance: "test-finding", async available() {}, async start(job) {
    assert.equal(job.repositoryRoot, root);
    assert.equal(job.moduleId, "browser-project");
    delivered.push(job.prompt);
    return "fix-chat";
  }}));
  await fix.click();
  const host = card.locator(".finding-picker").getByRole("button", {name: "DeepSeek Harness", exact: true});
  await host.waitFor();
  assert.deepEqual(delivered, []);
  const sending = page.waitForRequest(request => new URL(request.url()).pathname === "/api/findings/fix");
  await host.click();
  await card.locator(".finding-fix-status").filter({hasText: "Поручение отправлено в новый чат DeepSeek Harness."}).waitFor();
  const args = (await sending).postDataJSON();
  assert.ok(args.id && args.reviewId === review.review_id && args.findingId === "finding-link");
  const repeated = await page.request.post(origin + "/api/findings/fix", {data: args});
  assert.equal((await repeated.json()).chatId, "fix-chat");
  const invalid = await page.request.post(origin + "/api/findings/fix", {data: {...args, findingId: "absent"}});
  assert.equal(invalid.status(), 400);
  assert.deepEqual(delivered, ["[ArchiView fix] " + fixPrompt.replace(/\r\n/g, "\n")]);
  await card.getByLabel("Статус", {exact:true}).selectOption("accepted");
  await card.getByLabel("Решение", {exact:true}).fill("Принято для этого среза.");
  await card.getByRole("button", {name:"Сохранить решение"}).click();
  await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('[data-finding-id="finding-link"] select')?.value === "accepted" &&
    document.querySelector("#tab-composition")?.textContent === "Композиция · 1");
  await page.reload();
  await page.locator("#tab-composition").click();
  await card.waitFor();
  assert.equal(await card.getByLabel("Решение", {exact:true}).inputValue(), "Принято для этого среза.");
  assert.equal(await card.locator("h3").innerText(), "Проверить пункт");
  assert.equal(await page.locator(".review-picker").count(), 0);
  const link = card.locator(".finding-clauses button").first();
  await link.waitFor();
  const requested: string[] = [];
  await page.route("**/api/module?**", (route) => {
    requested.push(new URL(route.request().url()).search);
    if (requested.length === 1) return route.fulfill({ status: 500, json: { error: "Документ временно недоступен" } });
    if (requested.length === 2) return route.fulfill({ status: 409, json: { code: "STALE_VIEW", error: "Обновите сравнение" } });
    return route.continue();
  });
  await link.click();
  const retry = page.getByRole("button", { name: "Повторить", exact: true });
  for (const error of ["Документ временно недоступен", "Обновите сравнение"]) {
    await page.getByText(error, { exact: true }).waitFor();
    assert.equal(await page.locator("[data-historical-clause]").count(), 0);
    await retry.click();
  }
  const clause = page.locator(".clause-target:focus");
  await clause.waitFor();
  assert.equal(await clause.getAttribute("data-clause-id"), reference.id);
  assert.equal(requested[1], requested[0], "the first retry must keep the same module and view");
});

test("legacy typed composition reports render while untyped reports stay out of analysis tabs", browserOptions, async t => {
  const defer = await fixtureCleanup(t);
  const root = await browserProject(defer);
  const app = await createArchiView({root});
  const origin = await listen(defer, app.server);
  const input = createReviewInput(digest(app.store.snapshotRoot), null, await captureWorkingTree(root), "browser-feature");
  input.report.analysis.model = input.manifest.model = {provider:"test", id:"legacy"};
  input.report.analysis.prompt_digest = input.manifest.prompt_digest = digest("legacy");
  input.report.analysis.input_digest = digest(input.manifest);
  await app.reports.saveReview(input);
  const before = (await app.reports.readReviews())[0];
  const page = await (await browserContext(defer)).newPage();
  await page.goto(origin + "/#src");
  await page.locator(".contract-paper").waitFor();
  assert.equal(await page.locator("#tab-composition").isVisible(), false);
  await page.locator("#tab-implementation").click();
  await page.locator("#document-panel #analyze-module").waitFor();
  assert.equal(await page.locator(".review-body, .review-picker").count(), 0);

  const legacy = createReviewInput(digest(app.store.snapshotRoot), null, await captureWorkingTree(root),
    "browser-project", {analysisType:"composition"});
  completeChecks(legacy);
  legacy.report.assessment.current = {verdict:"consistent", summary:"Композиция проверена."};
  legacy.manifest.analysis_type = "grasp";
  legacy.manifest.analyzer.name = legacy.report.analysis.analyzer.name = "archiview-grasp";
  legacy.manifest.instructions = legacy.manifest.instructions.replace("archiview.composition", "archiview.grasp");
  legacy.report.extensions = {...legacy.report.extensions, "archiview.grasp":legacy.report.extensions?.["archiview.composition"],
    "archiview.composition":[]};
  legacy.report.analysis.model = legacy.manifest.model = {provider:"test", id:"legacy-composition"};
  legacy.report.analysis.prompt_digest = legacy.manifest.prompt_digest = digest("legacy composition");
  legacy.report.analysis.input_digest = digest(legacy.manifest);
  await app.reports.saveReview(legacy);
  await page.goto(origin);
  await page.locator("#tab-composition").click();
  await page.getByRole("heading", {name:"browser-feature", exact:true}).waitFor();
  assert.equal(await page.getByText("Исполнитель · Fixture task", {exact:true}).count(), 1);
  assert.deepEqual((await app.reports.readReviews()).find(entry => entry.review_id === before.review_id), before);
});
