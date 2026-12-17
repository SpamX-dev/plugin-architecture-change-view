import { execFile } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { RelationEdge } from "../../framework/module-relations/types.js";
import { JavaIndexError } from "./java-error.js";

declare const ARCHIVIEW_JAVA_WORKER: string;
const run = promisify(execFile);

export interface JavaProjectIndex {
  edges: RelationEdge[];
  indexed: number;
}

/** In packaged builds parsing stays off the server loop; source launches use the same module directly. */
export async function indexJavaProject(
  root: string,
  files: string[],
  owners: ReadonlyMap<string, string>,
  temp: string,
): Promise<JavaProjectIndex> {
  if (typeof ARCHIVIEW_JAVA_WORKER === "undefined") {
    const { readJavaProject } = await import("./java.js");
    return readJavaProject(root, files, owners);
  }
  const input = path.join(temp, "java-input.json");
  const output = path.join(temp, "java-output.json");
  await writeFile(input, JSON.stringify({ root, files, owners: Object.fromEntries(owners) }), { flag: "wx" });
  try {
    const worker = fileURLToPath(new URL(ARCHIVIEW_JAVA_WORKER, import.meta.url));
    try {
      await run(process.execPath, [worker, input, output], {
        cwd: root, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
      });
    } catch (cause) {
      const failure = cause as { stderr?: string; stdout?: string; message?: string };
      const detail = failure.stderr?.trim() || failure.stdout?.trim() || failure.message || String(cause);
      throw new JavaIndexError("INCOMPLETE_VIEW", "Java-индексатор завершился с ошибкой: " + detail.slice(-1600));
    }
    let result: unknown;
    try {
      result = JSON.parse(await readFile(output, "utf8"));
    } catch {
      throw new JavaIndexError("INCOMPLETE_VIEW", "Java-индексатор не вернул результат.");
    }
    if (!result || typeof result !== "object") {
      throw new JavaIndexError("INCOMPLETE_VIEW", "Java-индексатор вернул некорректный результат.");
    }
    const value = result as {
      indexed?: unknown;
      edges?: unknown;
      error?: { code?: unknown; message?: unknown };
    };
    if (value.error) {
      const code = value.error.code === "STALE_VIEW" ? "STALE_VIEW" : "INCOMPLETE_VIEW";
      const message = typeof value.error.message === "string"
        ? value.error.message
        : "Java-индексатор завершился с ошибкой.";
      throw new JavaIndexError(code, message);
    }
    if (!Number.isSafeInteger(value.indexed) || !Array.isArray(value.edges)) {
      throw new JavaIndexError("INCOMPLETE_VIEW", "Java-индексатор вернул некорректный результат.");
    }
    return { indexed: value.indexed as number, edges: value.edges as RelationEdge[] };
  } finally {
    await rm(input, { force: true });
    await rm(output, { force: true });
  }
}
