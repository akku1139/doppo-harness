import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type tsTypes from "typescript";
import { isWithinRoot, normalizeFsPath } from "./path-utils.js";

export interface FileDiagnostic {
  line: number;
  col: number;
  code: number;
  message: string;
  severity: "error" | "warning";
}

type TsModule = typeof tsTypes;

let cachedTs: TsModule | null | undefined;

function loadTypeScript(): TsModule | null {
  if (cachedTs !== undefined) return cachedTs;
  try {
    const req = createRequire(import.meta.url);
    cachedTs = req("typescript") as TsModule;
  } catch {
    cachedTs = null;
  }
  return cachedTs;
}

const TS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts"]);

function findNearestTsConfig(
  filePath: string,
  rootDir: string,
): string | null {
  const root = path.resolve(rootDir);
  let dir = path.resolve(path.dirname(filePath));
  if (!isWithinRoot(root, dir)) return null;
  const normalizedRoot = normalizeFsPath(root);
  while (isWithinRoot(root, dir)) {
    const candidate = path.join(dir, "tsconfig.json");
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // keep walking
    }
    if (normalizeFsPath(dir) === normalizedRoot) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function getTypeScriptDiagnostics(
  filePath: string,
  rootDir: string,
  maxDiagnostics = 5,
): FileDiagnostic[] {
  try {
    const absPath = path.resolve(filePath);
    const ext = path.extname(absPath).toLowerCase();
    if (!TS_EXTENSIONS.has(ext)) return [];

    const tsconfigPath = findNearestTsConfig(absPath, rootDir);
    if (!tsconfigPath) return [];

    const ts = loadTypeScript();
    if (!ts) return [];

    const readResult = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    if (readResult.error) return [];

    const parsed = ts.parseJsonConfigFileContent(
      readResult.config,
      ts.sys,
      path.dirname(tsconfigPath),
      undefined,
      tsconfigPath,
    );

    const options: tsTypes.CompilerOptions = {
      ...parsed.options,
      noEmit: true,
      skipLibCheck: true,
    };

    const rootNames = [...(parsed.fileNames ?? [])];
    const normalizedTarget = normalizeFsPath(absPath);
    if (
      !rootNames.some((name) => normalizeFsPath(name) === normalizedTarget)
    ) {
      rootNames.push(absPath);
    }

    const program = ts.createProgram({ rootNames, options });
    const sourceFile = program
      .getSourceFiles()
      .find((sf) => normalizeFsPath(sf.fileName) === normalizedTarget);
    if (!sourceFile) return [];

    const raw = [
      ...program.getSyntacticDiagnostics(sourceFile),
      ...program.getSemanticDiagnostics(sourceFile),
    ].filter((d) => d.category === ts.DiagnosticCategory.Error);

    const result: FileDiagnostic[] = [];
    for (const diagnostic of raw) {
      if (result.length >= maxDiagnostics) break;
      let line = 1;
      let col = 1;
      if (diagnostic.start !== undefined) {
        const pos = sourceFile.getLineAndCharacterOfPosition(diagnostic.start);
        line = pos.line + 1;
        col = pos.character + 1;
      }
      result.push({
        line,
        col,
        code: diagnostic.code,
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
        severity: "error",
      });
    }
    return result;
  } catch {
    return [];
  }
}

export function formatDiagnosticsBlock(
  filePath: string,
  rootDir: string,
  diagnostics: readonly FileDiagnostic[],
): string {
  if (diagnostics.length === 0) return "";
  const relPath =
    path
      .relative(path.resolve(rootDir), path.resolve(filePath))
      .split(path.sep)
      .join("/") || path.basename(filePath);
  const lines = [`\n--- type diagnostics (${relPath}) ---`];
  for (const d of diagnostics) {
    lines.push(`L${d.line}:${d.col} TS${d.code}: ${d.message}`);
  }
  return lines.join("\n");
}
