import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse, type IToken } from "java-parser";
import { errorDetails } from "../../node-errors.js";
import type { RelationEdge, Site, SymbolReferences } from "../../framework/module-relations/types.js";
import { regularProjectFile } from "../project-sources/source-files.js";
import { JavaIndexError } from "./java-error.js";

type JavaNode = { name: string; children: Record<string, Array<JavaNode | IToken>> };
type Binding = TypeDefinition | "ambiguous" | "external" | "local";
type Position = Pick<Site, "line" | "column">;

interface TypeDefinition extends Site {
  file: string;
  name: string;
  fqn: string;
}

interface JavaImport {
  path: string;
  staticImport: boolean;
  wildcard: boolean;
  line: number;
  column: number;
}

interface TypeReference {
  name: string;
  line: number;
  column: number;
}

interface ParsedJavaFile {
  file: string;
  packageName: string;
  imports: JavaImport[];
  references: TypeReference[];
  definitions: TypeDefinition[];
  declaredTypes: Set<string>;
  typeParameters: Set<string>;
}

interface ParsedJava {
  file: ParsedJavaFile;
  bindings: Map<string, Binding>;
  wildcards: Set<string>;
}

interface Dependency {
  fromFile: string;
  target: TypeDefinition;
  site: Position;
}

export interface JavaIndexResult {
  edges: RelationEdge[];
  indexed: number;
}

const TYPE_KINDS = new Set([
  "normalClassDeclaration", "enumDeclaration", "recordDeclaration",
  "normalInterfaceDeclaration", "annotationInterfaceDeclaration",
]);
const TYPE_BODIES = new Set([
  "classBody", "enumBody", "recordBody", "interfaceBody", "annotationInterfaceBody",
]);
// Only wrappers that can directly contain a named member type are followed here.
// Blocks, field initializers and anonymous class bodies must not become package types.
const MEMBER_WRAPPERS = new Set([
  "classBodyDeclaration", "classMemberDeclaration", "interfaceMemberDeclaration",
  "annotationInterfaceMemberDeclaration", "enumBodyDeclarations", "recordBodyDeclaration",
]);
const TYPE_REFERENCE_NODES = new Set([
  "classType", "unannClassType", "classOrInterfaceTypeToInstantiate", "typeName",
]);

function isNode(value: JavaNode | IToken): value is JavaNode {
  return "children" in value;
}

function childValues(node: JavaNode) {
  const result: Array<JavaNode | IToken> = [];
  for (const children of Object.values(node.children)) result.push(...children);
  return result;
}

function childNodes(node: JavaNode) {
  return childValues(node).filter(isNode);
}

function directTokens(node: JavaNode) {
  return childValues(node).filter((value): value is IToken => !isNode(value));
}

function isIdentifier(token: IToken) {
  return token.tokenType.name === "Identifier";
}

function identifierTokens(node: JavaNode) {
  return directTokens(node).filter(isIdentifier).sort((a, b) => a.startOffset - b.startOffset);
}

function site(token: IToken): Position {
  return { line: token.startLine, column: token.startColumn };
}

function declarationParts(node: JavaNode) {
  const kind = childNodes(node).find(child => TYPE_KINDS.has(child.name));
  if (!kind) return undefined;
  const nameNode = childNodes(kind).find(child => child.name === "typeIdentifier");
  const token = nameNode && identifierTokens(nameNode)[0];
  if (!token) return undefined;
  const body = childNodes(kind).find(child => TYPE_BODIES.has(child.name));
  return { kind, name: token.image, token, body };
}

/** Member types are importable by a canonical name; local classes are only shadow names. */
function memberTypeDeclarations(body: JavaNode | undefined) {
  const found: JavaNode[] = [];
  function visit(container: JavaNode) {
    for (const child of childNodes(container)) {
      if (child.name === "classDeclaration" || child.name === "interfaceDeclaration") found.push(child);
      else if (MEMBER_WRAPPERS.has(child.name)) visit(child);
    }
  }
  if (body) visit(body);
  return found;
}

function collectTypeDefinitions(
  declaration: JavaNode,
  file: string,
  packageName: string,
  owner: string,
  definitions: TypeDefinition[],
) {
  const parts = declarationParts(declaration);
  if (!parts) return;
  const fqn = owner ? owner + "." + parts.name : packageName ? packageName + "." + parts.name : parts.name;
  definitions.push({ file, name: parts.name, fqn, ...site(parts.token) });
  for (const child of memberTypeDeclarations(parts.body)) {
    collectTypeDefinitions(child, file, packageName, fqn, definitions);
  }
}

function inspectTree(
  node: JavaNode,
  declaredTypes: Set<string>,
  typeParameters: Set<string>,
  references: TypeReference[],
) {
  if (node.name === "classDeclaration" || node.name === "interfaceDeclaration") {
    const parts = declarationParts(node);
    if (parts) declaredTypes.add(parts.name);
  }
  if (node.name === "typeParameter") {
    for (const token of identifierTokens(node)) typeParameters.add(token.image);
  }
  if (TYPE_REFERENCE_NODES.has(node.name)) {
    const tokens = identifierTokens(node);
    const name = tokens.map(token => token.image).join(".");
    // `var` is a local-variable keyword in this type position, not a class name.
    if (tokens.length && name !== "var") references.push({ name, ...site(tokens[0]) });
  }
  for (const child of childNodes(node)) inspectTree(child, declaredTypes, typeParameters, references);
}

function parseFailure(file: string, cause: unknown) {
  const reason = cause instanceof Error ? cause.message.split(/\r?\n/)[0] : String(cause);
  return new JavaIndexError("INCOMPLETE_VIEW", "Не удалось разобрать Java-файл " + file + ": " + reason);
}

function parseJava(file: string, source: string): ParsedJavaFile {
  let tree: JavaNode;
  try {
    tree = parse(source) as unknown as JavaNode;
  } catch (cause) {
    throw parseFailure(file, cause);
  }
  const unit = childNodes(tree).find(node =>
    node.name === "ordinaryCompilationUnit" || node.name === "modularCompilationUnit");
  const packageNode = unit && childNodes(unit).find(node => node.name === "packageDeclaration");
  const packageName = packageNode ? identifierTokens(packageNode).map(token => token.image).join(".") : "";

  const imports: JavaImport[] = [];
  for (const node of unit ? childNodes(unit).filter(child => child.name === "importDeclaration") : []) {
    const nameNode = childNodes(node).find(child => child.name === "packageOrTypeName");
    const tokens = nameNode ? identifierTokens(nameNode) : [];
    if (!tokens.length) continue;
    imports.push({
      path: tokens.map(token => token.image).join("."),
      staticImport: Boolean(node.children.Static?.length),
      wildcard: Boolean(node.children.Star?.length),
      ...site(tokens[0]),
    });
  }

  const definitions: TypeDefinition[] = [];
  for (const declarationNode of unit ? childNodes(unit).filter(child => child.name === "typeDeclaration") : []) {
    const declaration = childNodes(declarationNode).find(child =>
      child.name === "classDeclaration" || child.name === "interfaceDeclaration");
    if (declaration) collectTypeDefinitions(declaration, file, packageName, "", definitions);
  }

  const declaredTypes = new Set<string>();
  const typeParameters = new Set<string>();
  const references: TypeReference[] = [];
  inspectTree(tree, declaredTypes, typeParameters, references);
  return { file, packageName, imports, references, definitions, declaredTypes, typeParameters };
}

function uniqueType(definitions: Map<string, TypeDefinition[]>, name: string): Binding | undefined {
  const found = definitions.get(name);
  if (!found?.length) return undefined;
  return found.length === 1 ? found[0] : "ambiguous";
}

function sameBinding(left: Binding, right: Binding) {
  if (left === right) return true;
  return typeof left === "object" && typeof right === "object" && left.fqn === right.fqn;
}

function bindSingle(file: ParsedJava, name: string, binding: Binding) {
  const current = file.bindings.get(name);
  if (current === undefined) file.bindings.set(name, binding);
  else if (!sameBinding(current, binding)) file.bindings.set(name, "ambiguous");
}

function resolveSimple(
  file: ParsedJava,
  definitions: Map<string, TypeDefinition[]>,
  name: string,
): Binding {
  if (file.file.declaredTypes.has(name) || file.file.typeParameters.has(name)) return "local";
  const imported = file.bindings.get(name);
  if (imported !== undefined) return imported;
  const own = uniqueType(definitions, file.file.packageName ? file.file.packageName + "." + name : name);
  if (own !== undefined) return own;
  const matches: TypeDefinition[] = [];
  for (const prefix of file.wildcards) {
    const target = uniqueType(definitions, prefix + "." + name);
    if (target === "ambiguous") return target;
    if (typeof target === "object") matches.push(target);
  }
  const unique = [...new Map(matches.map(target => [target.fqn, target])).values()];
  if (unique.length === 1) return unique[0];
  if (unique.length > 1) return "ambiguous";
  return "external";
}

function resolveType(
  file: ParsedJava,
  definitions: Map<string, TypeDefinition[]>,
  name: string,
): Binding {
  if (!name.includes(".")) return resolveSimple(file, definitions, name);
  const parts = name.split(".");
  const first = resolveSimple(file, definitions, parts[0]);
  if (first === "ambiguous" || first === "local") return first;
  if (typeof first === "object") {
    return uniqueType(definitions, first.fqn + "." + parts.slice(1).join(".")) ?? "external";
  }
  return uniqueType(definitions, name) ?? "external";
}

function longestTypePrefix(definitions: Map<string, TypeDefinition[]>, parts: string[]): Binding | undefined {
  for (let length = parts.length - 1; length > 0; length--) {
    const target = uniqueType(definitions, parts.slice(0, length).join("."));
    if (target === "ambiguous" || target) return target;
  }
  return undefined;
}

function resolveImports(
  file: ParsedJava,
  definitions: Map<string, TypeDefinition[]>,
  dependencies: Dependency[],
) {
  for (const declaration of file.file.imports) {
    const parts = declaration.path.split(".");
    const simple = parts.at(-1)!;
    const target = uniqueType(definitions, declaration.path);
    const at = { line: declaration.line, column: declaration.column };
    if (!declaration.staticImport) {
      if (declaration.wildcard) {
        if (target === "ambiguous") continue;
        if (typeof target === "object") dependencies.push({ fromFile: file.file.file, target, site: at });
        file.wildcards.add(declaration.path);
      } else if (target === "ambiguous") {
        bindSingle(file, simple, "ambiguous");
      } else if (typeof target === "object") {
        dependencies.push({ fromFile: file.file.file, target, site: at });
        bindSingle(file, simple, target);
      } else {
        bindSingle(file, simple, "external");
      }
      continue;
    }
    if (declaration.wildcard) {
      if (typeof target === "object") {
        dependencies.push({ fromFile: file.file.file, target, site: at });
        file.wildcards.add(declaration.path);
      }
      continue;
    }
    if (target === "ambiguous") continue;
    if (typeof target === "object") {
      dependencies.push({ fromFile: file.file.file, target, site: at });
      bindSingle(file, simple, target);
      continue;
    }
    const owner = longestTypePrefix(definitions, parts);
    if (typeof owner === "object") {
      dependencies.push({ fromFile: file.file.file, target: owner, site: at });
    }
  }
}

function relationEdges(dependencies: Dependency[], owners: ReadonlyMap<string, string>) {
  interface Group {
    from: string;
    to: string;
    symbols: Map<string, { references: SymbolReferences; seen: Set<string> }>;
  }
  const groups = new Map<string, Group>();
  for (const dependency of dependencies) {
    const from = owners.get(dependency.fromFile);
    const to = owners.get(dependency.target.file);
    if (!from || !to || from === to) continue;
    const groupKey = JSON.stringify([from, to]);
    let group = groups.get(groupKey);
    if (!group) groups.set(groupKey, group = { from, to, symbols: new Map() });
    const symbolId = "java:" + dependency.target.fqn;
    let symbol = group.symbols.get(symbolId);
    if (!symbol) {
      const definition = { file: dependency.target.file, line: dependency.target.line, column: dependency.target.column };
      group.symbols.set(symbolId, symbol = {
        references: { id: symbolId, name: dependency.target.name, definition, uses: [] },
        seen: new Set(),
      });
    }
    const useKey = JSON.stringify([dependency.fromFile, dependency.site.line, dependency.site.column]);
    if (symbol.seen.has(useKey)) continue;
    symbol.seen.add(useKey);
    symbol.references.uses.push({ file: dependency.fromFile, ...dependency.site });
  }
  const edges: RelationEdge[] = [];
  for (const group of groups.values()) {
    const symbols = [...group.symbols.values()].map(({ references }) => {
      references.uses.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
      return references;
    }).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    edges.push({ from: group.from, to: group.to, symbols });
  }
  edges.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  return edges;
}

/** Resolve Java types only to definitions owned by the snapshot; every reference remains evidence. */
export function extractJavaEdges(
  sources: Record<string, string>,
  owners: ReadonlyMap<string, string>,
): JavaIndexResult {
  const files = Object.entries(sources)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([file, source]) => parseJava(file, source.replace(/\r\n?/g, "\n")));
  const definitions = new Map<string, TypeDefinition[]>();
  for (const file of files) {
    for (const definition of file.definitions) {
      const list = definitions.get(definition.fqn) ?? [];
      list.push(definition);
      definitions.set(definition.fqn, list);
    }
  }
  const dependencies: Dependency[] = [];
  for (const parsed of files) {
    const file: ParsedJava = { file: parsed, bindings: new Map(), wildcards: new Set() };
    resolveImports(file, definitions, dependencies);
    for (const reference of parsed.references) {
      const target = resolveType(file, definitions, reference.name);
      if (typeof target === "object") {
        dependencies.push({ fromFile: parsed.file, target, site: { line: reference.line, column: reference.column } });
      }
    }
  }
  return { edges: relationEdges(dependencies, owners), indexed: files.length };
}

/** Read the snapshot files before parsing so CRLF and positions agree with stored evidence. */
export async function readJavaProject(
  root: string,
  files: string[],
  owners: ReadonlyMap<string, string>,
): Promise<JavaIndexResult> {
  const sources: Record<string, string> = Object.create(null);
  for (const file of [...files].sort()) {
    try {
      if (!await regularProjectFile(root, file)) throw new JavaIndexError("STALE_VIEW", "Файл изменился: " + file);
      sources[file] = await readFile(path.join(root, file), "utf8");
    } catch (cause) {
      if (cause instanceof JavaIndexError) throw cause;
      const code = errorDetails(cause).code;
      if (code === "ENOENT" || code === "ENOTDIR") throw new JavaIndexError("STALE_VIEW", "Файл изменился: " + file);
      throw new JavaIndexError("INCOMPLETE_VIEW", "Не удалось прочитать Java-файл " + file + ": " + errorDetails(cause).message);
    }
  }
  return extractJavaEdges(sources, owners);
}
