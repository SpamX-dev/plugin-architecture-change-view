import { readFile, writeFile } from "node:fs/promises";
import { JavaIndexError } from "./java-error.js";
import { readJavaProject } from "./java.js";

interface WorkerInput {
  root: string;
  files: string[];
  owners: Record<string, string>;
}

const [inputPath, outputPath] = process.argv.slice(2);
if (!inputPath || !outputPath) throw new Error("Java indexer requires input and output paths.");

try {
  const input = JSON.parse(await readFile(inputPath, "utf8")) as WorkerInput;
  const result = await readJavaProject(input.root, input.files, new Map(Object.entries(input.owners)));
  await writeFile(outputPath, JSON.stringify(result), { flag: "wx" });
} catch (cause) {
  const code = cause instanceof JavaIndexError ? cause.code : "INCOMPLETE_VIEW";
  const message = cause instanceof Error ? cause.message : String(cause);
  await writeFile(outputPath, JSON.stringify({ error: { code, message } }), { flag: "wx" });
}
